// @vitest-environment happy-dom

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  VIBE_INTAKE_THREAD_ID_PREFIX,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_STEER_THREAD_ID_PREFIX,
  VibeBoardStreamItem,
  type EnvironmentId,
  type HostVitals,
  type IsoDateTime,
  type ModelSelection,
  type OrchestrationShellSnapshot,
  type ProviderAccountSwitchState,
  type ProviderApiKeyAccounts,
  type ProviderInstanceConfig,
  type ProjectId,
  type ProjectScript,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
  type VcsStatusResult,
  type VibeAutoIntakeRunId,
  type VibeBoardSnapshot,
  type VibeBoardSteeringState,
  type VibeItem,
  type VibeItemId,
  type VibeItemWait,
  type VibeMergeGroupId,
  type VibeNote,
  type VibeNoteId,
  type VibeReleaseHistoryEntry,
  type VibeReleaseId,
  type VibeReview,
  type VibeTag,
  NonNegativeInt,
  VibeHostResourceName,
} from "@t3tools/contracts";
import { VIBE_BOARD_HOLDING_STATUSES } from "@t3tools/shared/vibe";
import { VIBE_ATTENTION_ASK_MAX_LENGTH } from "@t3tools/shared/vibeAttention";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { AsyncResult, type Atom } from "effect/unstable/reactivity";
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it as defineTest, vi } from "vite-plus/test";
import {
  centerOf,
  createPointer,
  expectSafeScrollport,
  inBrowser,
  phoneInset,
  settle,
  simulateBottomSafeArea,
} from "../../../test/browserGeometry";
import { MOBILE_COLUMN_STORAGE_KEY } from "./vibeMobileLane";

const decodeVibeBoardStreamItem = Schema.decodeUnknownSync(VibeBoardStreamItem);

type FixtureSettings = Pick<
  ServerSettings,
  "providers" | "providerInstances" | "providerApiKeyAccounts" | "chatMode" | "sharedBackend"
>;

const fixture = vi.hoisted(() => ({
  redrawnCards: [] as Array<VibeItemId>,
  boardRedraws: 0,
  settingsByEnvironment: new Map<EnvironmentId, FixtureSettings>(),
  noKeyAccounts: {} as ServerSettings["providerApiKeyAccounts"],
  configsAtom: { _tag: "configs" },
  boardAtom: { _tag: "board" },
  serverConfigAtom: { _tag: "serverConfig" },
  vcsActionStateAtom: { _tag: "vcsActionState" },
  terminalMetadataAtom: { _tag: "terminalMetadata" },
  boardResult: null as unknown,
  refreshBoard: vi.fn(),
  connection: { phase: "connected" } as {
    readonly phase: "connected" | "connecting" | "reconnecting" | "offline" | "error";
    readonly lostConnectionAt?: number;
  },
  retryNow: vi.fn(async (_environmentId?: unknown) => ({ _tag: "Success" })),
  configs: new Map<
    string,
    {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly environment: { readonly label: string };
      readonly vibeMergeAfter?: boolean;
      readonly vibeMergeGroups?: boolean;
      readonly vibeMergeAnyway?: boolean;
      readonly vibeSwitchPausedModel?: boolean;
    }
  >(),
  providerInstances: {} as Record<string, ProviderInstanceConfig>,
  chatMode: "standard" as ServerSettings["chatMode"],
  sharedBackend: {
    maxActiveThreads: 6,
    instances: {},
  } as ServerSettings["sharedBackend"],
  keyAccountsByEnvironment: new Map<string, ServerSettings["providerApiKeyAccounts"]>(),
  updateProviderSettings: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  createClaudeAccount: vi.fn(async (_args?: unknown) => ({
    _tag: "Success",
    value: { instanceId: ProviderInstanceId.make("claude_added") },
  })),
  projects: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly defaultModelSelection: null;
    readonly scripts?: ReadonlyArray<ProjectScript>;
  }>,
  projectThreads: [] as Array<Record<string, unknown>>,
  /** Hands `projectThreads` to the thread atoms the board really subscribes to. */
  publishProjectThreads: () => {},
  vcsStatusByScope: new Map<string, VcsStatusResult | null>(),
  defaultVcsStatus: null as VcsStatusResult | null,
  vcsStatusQueries: [] as Array<{ readonly environmentId: string; readonly cwd: string }>,
  hostVitalsByEnv: new Map<string, HostVitals | null>(),
  hostVitalsQueries: [] as Array<string>,
  primaryEnvironmentId: null as EnvironmentId | null,
  refreshVcsStatus: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  vcsPull: vi.fn(async (_args?: unknown) => ({
    _tag: "Success",
    value: { status: "pulled", refName: "main", upstreamRef: "origin/main" },
  })),
  updateProject: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  terminalOpen: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  terminalWrite: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  terminalClose: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
  boardTerminals: [] as Array<{
    readonly target: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly terminalId: string;
    };
    readonly state: {
      readonly hasRunningSubprocess: boolean;
      readonly working?: boolean;
    };
  }>,
  fileScripts: [] as Array<{
    readonly name: string;
    readonly command: string;
  }>,
  refreshFileScripts: vi.fn(),
  updateBoard:
    vi.fn<
      (
        _args?: unknown,
      ) => Promise<
        | { _tag: "Success"; value: VibeBoardSnapshot }
        | { _tag: "Failure"; cause?: Cause.Cause<unknown> }
      >
    >(),
  renameTag: vi.fn(async () => ({ _tag: "Success" })),
  steerAutoIntake: vi.fn(async (_input: unknown) => ({ _tag: "Success" })),
  autoIntake: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: { threadId: "thread-intake-1" as ThreadId },
  })),
  interruptTurn: vi.fn(
    async (
      _args?: unknown,
    ): Promise<{ _tag: "Success" } | { _tag: "Failure"; cause?: unknown }> => ({
      _tag: "Success" as const,
    }),
  ),
  setWorktreeRetention: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  createItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  startItem: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  setMergeAfter: vi.fn(async (_args?: unknown): Promise<unknown> => ({ _tag: "Success" })),
  liftMergeAfter: vi.fn(async (_args?: unknown): Promise<unknown> => ({ _tag: "Success" })),
  setContainedIn: vi.fn(async (_args?: unknown): Promise<unknown> => ({ _tag: "Success" })),
  setMergeGroup: vi.fn(async (_args?: unknown): Promise<unknown> => ({ _tag: "Success" })),
  clearMergeGroup: vi.fn(async (_args?: unknown): Promise<unknown> => ({ _tag: "Success" })),
  mergeAnyway: vi.fn(
    async (_args?: unknown): Promise<unknown> => ({
      _tag: "Success",
      value: { status: "merging" },
    }),
  ),
  shipRelease: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  clearMergeWait: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  retryItem: vi.fn(
    async (
      _input: unknown,
    ): Promise<{ _tag: "Success" } | { _tag: "Failure"; cause: unknown }> => ({ _tag: "Success" }),
  ),
  steerItem: vi.fn(
    async (
      _args?: unknown,
    ): Promise<
      | {
          _tag: "Success";
          value: {
            readonly delivery: "thread" | "queued";
            readonly threadId: ThreadId | null;
          };
        }
      | { _tag: "Failure"; cause?: unknown }
    > => ({
      _tag: "Success" as const,
      value: { delivery: "thread", threadId: "vibe-item:item-1" as ThreadId },
    }),
  ),
  steerBoard: vi.fn(
    async (
      _args?: unknown,
    ): Promise<
      | {
          _tag: "Success";
          value: {
            readonly threadId: ThreadId;
            readonly steering: VibeBoardSteeringState;
          };
        }
      | { _tag: "Failure"; cause?: unknown }
    > => {
      const threadId = `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:run-1` as ThreadId;
      return {
        _tag: "Success" as const,
        value: {
          threadId,
          steering: {
            active: true,
            threadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Clean up outdated tickets",
          },
        },
      };
    },
  ),
  moveItem: vi.fn(
    async (
      args?: unknown,
    ): Promise<
      | { _tag: "Success"; value: { readonly itemId: VibeItemId; readonly updatedAt: string } }
      | { _tag: "Failure"; cause?: unknown }
    > => {
      const itemId =
        (args as { readonly input?: { readonly itemId?: VibeItemId } } | undefined)?.input
          ?.itemId ?? ("item-1" as VibeItemId);
      return {
        _tag: "Success" as const,
        value: { itemId, updatedAt: "2026-12-10T12:05:00.000Z" },
      };
    },
  ),
  startProviderAccountSwitch: vi.fn(
    async (_args?: unknown): Promise<{ _tag: "Success"; value: ProviderAccountSwitchState }> => ({
      _tag: "Success" as const,
      value: {
        id: "switch-1",
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "waiting_for_authentication" as const,
        message: null,
        authUrl: "https://example.com/auth",
        previousAccountLabel: null,
        currentAccountLabel: null,
        startedAt: "2026-12-10T12:00:00.000Z",
        updatedAt: "2026-12-10T12:00:00.000Z",
      },
    }),
  ),
  getProviderAccountSwitch: vi.fn(async () => ({ _tag: "Success" as const, value: null })),
  clearInterruptHold: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  deployRelease: vi.fn(
    async (
      _args?: unknown,
    ): Promise<{ _tag: "Success" } | { _tag: "Failure"; cause?: unknown }> => ({
      _tag: "Success" as const,
    }),
  ),
  clearDone: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: { deletedCount: 2 },
  })),
  cleanupStorage: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
  })),
  previewItemReset: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: {
      refusal: null,
      uncommittedFiles: 0,
      unmergedCommits: 0,
      worktreeBytes: 4096,
      keepWorktree: false,
      unsavedWorkNote: null as string | null,
    },
  })),
  resetItem: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: { worktreeRemoved: true, savedWorkRef: null, notes: [] },
  })),
  updateItem: vi.fn<(args?: unknown) => Promise<unknown>>(async () => ({ _tag: "Success" })),
  requeueItem: vi.fn<(args?: unknown) => Promise<unknown>>(async () => ({ _tag: "Success" })),
  switchPausedModel: vi.fn<(args?: unknown) => Promise<unknown>>(async () => ({
    _tag: "Success",
  })),
  deleteItem: vi.fn<(args?: unknown) => Promise<unknown>>(async () => ({ _tag: "Success" })),
  noopCommand: vi.fn(async () => ({ _tag: "Success" })),
  navigate: vi.fn(),
  nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === fixture.configsAtom) return fixture.configs;
      if (atom === fixture.serverConfigAtom) return null;
      if (atom === fixture.vcsActionStateAtom) {
        return { isRunning: false, operation: null, error: null };
      }
      // Chat lists stay real, so a test sees exactly the redraws their updates cause.
      const { label } = atom as Atom.Atom<unknown>;
      if (label?.[0].startsWith("environment-thread-shell")) {
        return actual.useAtomValue(atom as Atom.Atom<unknown>);
      }
      return fixture.boardResult;
    },
    useAtomRefresh: () => fixture.refreshBoard,
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    readonly children?: ReactNode;
    readonly to?: string;
    readonly params?: Record<string, unknown>;
  }) => (
    <a
      {...rest}
      href={to ? "#" : undefined}
      data-to={typeof to === "string" ? to : undefined}
      data-params={params ? JSON.stringify(params) : undefined}
    >
      {children}
    </a>
  ),
  useNavigate: () => fixture.navigate,
}));

vi.mock("../../hooks/useNowMinute", () => ({
  subscribeNowMinute: () => () => {},
  useNowMinuteValue: <T,>(select: (nowMinute: string) => T) =>
    select(new Date(fixture.nowMs).toISOString().slice(0, 16)),
}));

vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: (id: EnvironmentId, select?: (settings: FixtureSettings) => unknown) => {
    const settings = {
      providers: {} as ServerSettings["providers"],
      providerInstances: fixture.providerInstances,
      providerApiKeyAccounts: (fixture.keyAccountsByEnvironment.get(id) ??
        fixture.noKeyAccounts) as FixtureSettings["providerApiKeyAccounts"],
      chatMode: fixture.chatMode,
      sharedBackend: fixture.sharedBackend,
    } as FixtureSettings;
    // The app hands back the same object until a setting changes.
    const held = fixture.settingsByEnvironment.get(id);
    const unchanged =
      held !== undefined &&
      held.providerInstances === settings.providerInstances &&
      held.providerApiKeyAccounts === settings.providerApiKeyAccounts &&
      held.chatMode === settings.chatMode &&
      held.sharedBackend === settings.sharedBackend;
    const current = unchanged ? held : settings;
    fixture.settingsByEnvironment.set(id, current);
    return select ? select(current) : current;
  },
  useUpdateEnvironmentSettings: () => vi.fn(),
}));

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useProject: () => null,
  // The board reads its projects once per redraw, so this counts redraws of the whole page.
  useProjects: () => {
    fixture.boardRedraws += 1;
    return fixture.projects;
  },
  useThreadShells: () => [],
}));

vi.mock("../../state/environments", () => ({
  useEnvironment: (id: EnvironmentId | null) => {
    if (!id) return null;
    const label = fixture.configs.get(id)?.environment.label;
    return label
      ? {
          environmentId: id,
          label,
          connection: fixture.connection,
          serverConfig: { storageCleanupThreads: true, storageCleanupAskChats: true },
        }
      : null;
  },
  useEnvironments: () => [],
  useEnvironmentsWhen: () => [],
  usePrimaryEnvironmentId: () => fixture.primaryEnvironmentId,
  usePrimaryEnvironment: () => null,
  useEnvironmentLabelsById: () => new Map(),
  useEnvironmentHttpBaseUrl: () => null,
  useEnvironmentConnectionState: () => ({ status: "connected" }),
}));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  usePreparedConnection: () => ({ _tag: "None" }),
}));

vi.mock("../../state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/server")>()),
  environmentServerConfigsAtom: fixture.configsAtom,
  serverEnvironment: {
    configValueAtom: () => fixture.serverConfigAtom,
    hostVitals: (target: { readonly environmentId: string }) => ({
      _tag: "hostVitals",
      environmentId: target.environmentId,
    }),
    startStorageCleanup: { _tag: "startStorageCleanup" },
    askChatsToCleanStorage: { _tag: "askChatsToCleanStorage" },
    upsertKeybinding: { _tag: "upsertKeybinding" },
    refreshProviders: { _tag: "refreshProviders" },
    consumeProviderUsageReset: { _tag: "consumeProviderUsageReset" },
    updateSettings: { _tag: "updateSettings" },
    createClaudeAccount: { _tag: "createClaudeAccount" },
    startProviderAccountSwitch: { _tag: "startProviderAccountSwitch" },
    getProviderAccountSwitch: { _tag: "getProviderAccountSwitch" },
    openProviderAccountSwitchAuthLink: { _tag: "openProviderAccountSwitchAuthLink" },
    submitProviderAccountSwitchCode: { _tag: "submitProviderAccountSwitchCode" },
    cancelProviderAccountSwitch: { _tag: "cancelProviderAccountSwitch" },
  },
}));

vi.mock("../../state/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/projects")>()),
  projectEnvironment: {
    update: { _tag: "updateProject" },
  },
}));

vi.mock("../../state/terminal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/terminal")>()),
  terminalEnvironment: {
    open: { _tag: "terminalOpen" },
    write: { _tag: "terminalWrite" },
    close: { _tag: "terminalClose" },
    metadata: () => fixture.terminalMetadataAtom,
  },
}));

vi.mock("../../state/terminalSessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/terminalSessions")>()),
  useKnownTerminalSessions: () => fixture.boardTerminals,
  useTerminalMetadataLoaded: () => true,
}));

vi.mock("../../state/vcs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/vcs")>()),
  vcsEnvironment: {
    status: (target: {
      readonly environmentId: string;
      readonly input: { readonly cwd: string };
    }) => ({
      _tag: "vcsStatus",
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    }),
    refreshStatus: { _tag: "refreshVcsStatus" },
    init: { _tag: "vcsInit" },
    pull: { _tag: "vcsPull" },
  },
  vcsActionManager: {
    stateAtom: () => fixture.vcsActionStateAtom,
    runStackedAction: () => ({ _tag: "runStackedAction" }),
    track: async (
      _registry: unknown,
      _scope: unknown,
      _meta: unknown,
      execute: () => Promise<unknown>,
    ) => execute(),
    resetError: vi.fn(),
  },
}));

vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: (
    atom: {
      readonly _tag?: string;
      readonly environmentId?: string;
      readonly cwd?: string;
    } | null,
  ) => {
    if (atom?._tag === "vcsStatus" && atom.environmentId && atom.cwd) {
      fixture.vcsStatusQueries.push({ environmentId: atom.environmentId, cwd: atom.cwd });
      const key = `${atom.environmentId}:${atom.cwd}`;
      const status = fixture.vcsStatusByScope.has(key)
        ? (fixture.vcsStatusByScope.get(key) ?? null)
        : fixture.defaultVcsStatus;
      return {
        data: status,
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    if (atom?._tag === "hostVitals" && atom.environmentId) {
      fixture.hostVitalsQueries.push(atom.environmentId);
      return {
        data: fixture.hostVitalsByEnv.get(atom.environmentId) ?? null,
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    return {
      data: null,
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  },
}));

vi.mock("../../hooks/useT3ProjectFileScripts", () => ({
  useT3ProjectFileScripts: () => ({
    scripts: fixture.fileScripts,
    refresh: fixture.refreshFileScripts,
  }),
}));

// Every card asks for its worker activity once per redraw, so this counts redraws.
vi.mock("./vibeWorkerActivity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vibeWorkerActivity")>();
  return {
    ...actual,
    formatWorkerActivityPresentation: (
      ...args: Parameters<typeof actual.formatWorkerActivityPresentation>
    ) => {
      fixture.redrawnCards.push((args[0] as VibeItem).itemId);
      return actual.formatWorkerActivityPresentation(...args);
    },
  };
});

vi.mock("./VibeBoardTerminalDrawer", () => ({
  VibeBoardTerminalDrawer: ({
    environmentId,
    threadId,
    cwd,
    onHide,
  }: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly onHide: () => void;
  }) => (
    <div
      data-slot="vibe-board-terminal-drawer"
      data-environment-id={environmentId}
      data-thread-id={threadId}
      data-cwd={cwd}
    >
      <button type="button" aria-label="Hide project terminal" onClick={onHide}>
        Hide terminal
      </button>
    </div>
  ),
}));

vi.mock("../../state/threads", async (importOriginal) => {
  const { createClientThreadBindings } =
    await import("@t3tools/client-runtime/state/client-bindings");
  const { connectionAtomRuntime } = await import("../../connection/runtime");
  const { Atom } = await import("effect/unstable/reactivity");
  const { appAtomRegistry } = await import("../../rpc/atomRegistry");
  const snapshotAtom = Atom.make<OrchestrationShellSnapshot | null>(null).pipe(Atom.keepAlive);
  fixture.publishProjectThreads = () =>
    appAtomRegistry.set(snapshotAtom, {
      threads: fixture.projectThreads.map((thread) =>
        "projectId" in thread ? thread : Object.assign(thread, { projectId: "proj-1" }),
      ),
    } as unknown as OrchestrationShellSnapshot);
  return {
    ...(await importOriginal<typeof import("../../state/threads")>()),
    threadEnvironment: {
      interruptTurn: { _tag: "interruptTurn" },
    },
    environmentThreadShells: createClientThreadBindings({
      labelPrefix: "test",
      runtime: connectionAtomRuntime,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
      snapshotAtom: () => snapshotAtom,
    }).environmentThreadShells,
  };
});

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    board: () => fixture.boardAtom,
    releasePreview: () => fixture.boardAtom,
    updateBoard: { _tag: "updateBoard" },
    steerBoard: { _tag: "steerBoard" },
    setWorktreeRetention: { _tag: "setWorktreeRetention" },
    createItem: { _tag: "createItem" },
    steerAutoIntake: { _tag: "steerAutoIntake" },
    autoIntake: { _tag: "autoIntake" },
    renameTag: { _tag: "renameTag" },
    shipRelease: { _tag: "shipRelease" },
    deployRelease: { _tag: "deployRelease" },
    acknowledgeDeployFailure: { _tag: "acknowledgeDeployFailure" },
    markReleaseDeployed: { _tag: "markReleaseDeployed" },
    resumePausedDeploy: { _tag: "resumePausedDeploy" },
    stopPausedDeploy: { _tag: "stopPausedDeploy" },
    acceptItem: { _tag: "acceptItem" },
    startItem: { _tag: "startItem" },
    setMergeAfter: { _tag: "setMergeAfter" },
    liftMergeAfter: { _tag: "liftMergeAfter" },
    setContainedIn: { _tag: "setContainedIn" },
    setMergeGroup: { _tag: "setMergeGroup" },
    clearMergeGroup: { _tag: "clearMergeGroup" },
    mergeAnyway: { _tag: "mergeAnyway" },
    clearMergeWait: { _tag: "clearMergeWait" },
    retryItem: { _tag: "retryItem" },
    steerItem: { _tag: "steerItem" },
    moveItem: { _tag: "moveItem" },
    clearInterruptHold: { _tag: "clearInterruptHold" },
    clearDone: { _tag: "clearDone" },
    cleanupStorage: { _tag: "cleanupStorage" },
    decideHold: { _tag: "decideHold" },
    previewItemReset: { _tag: "previewItemReset" },
    resetItem: { _tag: "resetItem" },
    updateItem: { _tag: "updateItem" },
    requeueItem: { _tag: "requeueItem" },
    switchPausedModel: { _tag: "switchPausedModel" },
    deleteItem: { _tag: "deleteItem" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly _tag?: string }) => {
    if (cmd?._tag === "updateSettings") return fixture.updateProviderSettings;
    if (cmd?._tag === "createClaudeAccount") return fixture.createClaudeAccount;
    if (cmd?._tag === "updateBoard") return fixture.updateBoard;
    if (cmd?._tag === "steerBoard") return fixture.steerBoard;
    if (cmd?._tag === "renameTag") return fixture.renameTag;
    if (cmd?._tag === "steerAutoIntake") return fixture.steerAutoIntake;
    if (cmd?._tag === "autoIntake") return fixture.autoIntake;
    if (cmd?._tag === "interruptTurn") return fixture.interruptTurn;
    if (cmd?._tag === "setWorktreeRetention") return fixture.setWorktreeRetention;
    if (cmd?._tag === "createItem") return fixture.createItem;
    if (cmd?._tag === "startItem") return fixture.startItem;
    if (cmd?._tag === "shipRelease") return fixture.shipRelease;
    if (cmd?._tag === "setMergeAfter") return fixture.setMergeAfter;
    if (cmd?._tag === "liftMergeAfter") return fixture.liftMergeAfter;
    if (cmd?._tag === "setContainedIn") return fixture.setContainedIn;
    if (cmd?._tag === "setMergeGroup") return fixture.setMergeGroup;
    if (cmd?._tag === "clearMergeGroup") return fixture.clearMergeGroup;
    if (cmd?._tag === "mergeAnyway") return fixture.mergeAnyway;
    if (cmd?._tag === "clearMergeWait") return fixture.clearMergeWait;
    if (cmd?._tag === "retryItem") return fixture.retryItem;
    if (cmd?._tag === "steerItem") return fixture.steerItem;
    if (cmd?._tag === "moveItem") return fixture.moveItem;
    if (cmd?._tag === "startProviderAccountSwitch") return fixture.startProviderAccountSwitch;
    if (cmd?._tag === "getProviderAccountSwitch") return fixture.getProviderAccountSwitch;
    if (cmd?._tag === "clearInterruptHold") return fixture.clearInterruptHold;
    if (cmd?._tag === "deployRelease") return fixture.deployRelease;
    if (cmd?._tag === "clearDone") return fixture.clearDone;
    if (cmd?._tag === "cleanupStorage") return fixture.cleanupStorage;
    if (cmd?._tag === "previewItemReset") return fixture.previewItemReset;
    if (cmd?._tag === "resetItem") return fixture.resetItem;
    if (cmd?._tag === "updateItem") return fixture.updateItem;
    if (cmd?._tag === "requeueItem") return fixture.requeueItem;
    if (cmd?._tag === "switchPausedModel") return fixture.switchPausedModel;
    if (cmd?._tag === "deleteItem") return fixture.deleteItem;
    if (cmd?._tag === "updateProject") return fixture.updateProject;
    if (cmd?._tag === "terminalOpen") return fixture.terminalOpen;
    if (cmd?._tag === "terminalWrite") return fixture.terminalWrite;
    if (cmd?._tag === "terminalClose") return fixture.terminalClose;
    if (cmd?._tag === "refreshVcsStatus") return fixture.refreshVcsStatus;
    if (cmd?._tag === "vcsPull") return fixture.vcsPull;
    if (cmd?._tag === "retryNow") return fixture.retryNow;
    return fixture.noopCommand;
  },
}));

vi.mock("../../connection/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../connection/catalog")>();
  return {
    ...actual,
    environmentCatalog: { ...actual.environmentCatalog, retryNow: { _tag: "retryNow" } },
  };
});

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({ className }: { className: string }) => (
    <span className={className} aria-hidden />
  ),
}));

vi.mock("./VibeItemDetailPanel", () => ({
  VibeItemDetailPanel: ({
    item,
    activationHold,
  }: {
    item: VibeItem;
    activationHold?: string | null;
  }) => (
    <div role="dialog" aria-label="Item details" data-activation-hold={activationHold ?? ""}>
      {item.title}
    </div>
  ),
  vibeItemCardFocusId: (itemId: string) => `vibe-item-card-${itemId}`,
}));

// Its own browser test covers when it shows and what it says.
vi.mock("./VibeBackgroundLimitNotice", () => ({
  VibeBackgroundLimitNotice: ({ environmentId }: { environmentId: string }) => (
    <div hidden data-testid="background-limit-notice" data-environment-id={environmentId} />
  ),
}));

vi.mock("./VibeReleaseDialog", () => ({
  VibeReleaseDialog: ({
    open,
    initialTab,
    onCloseComplete,
    onOpenChange,
  }: {
    open: boolean;
    initialTab?: string;
    onCloseComplete?: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="dialog" aria-label="Release & Deploy">
        <div data-testid="release-tab">{initialTab}</div>
        <button
          type="button"
          onClick={() => {
            onOpenChange(false);
            onCloseComplete?.();
          }}
        >
          Close
        </button>
      </div>
    ) : null,
}));

import { astraModel, expectedAstra } from "../../../test/vibeCodex";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SidebarProvider } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import type { VibeBoardAction } from "./vibeBoardAction";
import { isRoleSubtitleTruncated, VibeBoardPage } from "./VibeBoardPage";

const ENV_ID = "env-1" as EnvironmentId;
const PROJECT_ID = "proj-1" as ProjectId;
const boardScrollportSelector = '[data-slot="vibe-board-scrollport"]';

function makeItem(id: string, status: VibeItem["status"]): VibeItem {
  return {
    itemId: id as VibeItemId,
    projectId: PROJECT_ID,
    title: `Item ${id}`,
    description: "",
    status,
    position: 0,
    workerThreadId: null,
    advisorThreadId: null,
    workspaceKind: "folder",
    branch: null,
    baseBranch: null,
    worktreePath: null,
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [],
    createdAt: "2026-12-10T11:00:00.000Z",
    updatedAt: "2026-12-10T11:00:00.000Z",
    startedAt: null,
    completedAt: null,
  };
}

function makeSnapshot(overrides: {
  readonly maxConcurrentAgents?: number;
  readonly status?: "running" | "paused";
  readonly autoDequeue?: boolean;
  readonly autoDequeueResumesAt?: string | null;
  readonly builder?: ModelSelection;
  readonly reviewer?: ModelSelection;
  readonly releaseApproval?: "auto" | "manual";
  readonly deployMode?: "manual" | "auto";
  readonly deployWorkflowFiles?: ReadonlyArray<string>;
  readonly deployPrompt?: string | null;
  readonly usesWorktrees?: boolean;
  readonly repositoryRoot?: string;
  readonly workspaceRoot?: string;
  readonly deployWorkspaceRoot?: string;
  readonly reuseChats?: boolean;
  readonly fastMode?: boolean;
  readonly updatedAt?: string;
  readonly items?: ReadonlyArray<VibeItem>;
  readonly reviews?: ReadonlyArray<VibeReview>;
  readonly notes?: ReadonlyArray<VibeNote>;
  readonly recentReleases?: ReadonlyArray<VibeReleaseHistoryEntry>;
  readonly activeDeployCount?: number;
  readonly steering?: VibeBoardSteeringState | null;
}): VibeBoardSnapshot {
  return {
    board: {
      projectId: PROJECT_ID,
      status: overrides.status ?? "running",
      maxConcurrentAgents: overrides.maxConcurrentAgents ?? 2,
      targetGrade: "A",
      maxReviewRounds: 6,
      modelSelection: overrides.builder ?? null,
      advisorModelSelection: null,
      reviewerModelSelection: overrides.reviewer ?? null,
      releaseModelSelection: null,
      releaseApproval: overrides.releaseApproval ?? "auto",
      targetBranch: null,
      autoReleaseReview: true,
      deployQueuePolicy: "every" as const,
      autoDeploySettleMinutes: 0,
      preInstallDrainMinutes: 0,
      deployMode: overrides.deployMode ?? "manual",
      deployWorkflowFiles: [...(overrides.deployWorkflowFiles ?? [])],
      deployPrompt: overrides.deployPrompt ?? null,
      deployModelSelection: null,
      autoDequeue: overrides.autoDequeue ?? true,
      ...(overrides.autoDequeueResumesAt !== undefined
        ? { autoDequeueResumesAt: overrides.autoDequeueResumesAt }
        : {}),
      keepWorktreeDefault: null,
      reuseChats: overrides.reuseChats ?? true,
      fastMode: overrides.fastMode ?? false,
      fastRelease: false,
      fastDeploy: false,
      tagStyles: {},
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: overrides.updatedAt ?? "2026-12-10T10:00:00.000Z",
    },
    items: [...(overrides.items ?? [])],
    reviews: [...(overrides.reviews ?? [])],
    notes: [...(overrides.notes ?? [])],
    recentReleases: [...(overrides.recentReleases ?? [])],
    ...(overrides.activeDeployCount !== undefined
      ? { activeDeployCount: overrides.activeDeployCount }
      : {}),
    ...(overrides.steering !== undefined ? { steering: overrides.steering } : {}),
    ...(overrides.repositoryRoot !== undefined ? { repositoryRoot: overrides.repositoryRoot } : {}),
    ...(overrides.workspaceRoot !== undefined ? { workspaceRoot: overrides.workspaceRoot } : {}),
    ...(overrides.deployWorkspaceRoot !== undefined
      ? { deployWorkspaceRoot: overrides.deployWorkspaceRoot }
      : {}),
    usesWorktrees: overrides.usesWorktrees ?? false,
    baseBranch: "main",
    availableBranches: ["main"],
  };
}

const finishedWorktrees = {
  count: NonNegativeInt.make(3),
  bytes: NonNegativeInt.make(52 * 1024 ** 3),
  unmeasured: NonNegativeInt.make(0),
};

function renderBoard(container: HTMLDivElement) {
  const root = createRoot(container);
  return {
    root,
    async render(environmentId = ENV_ID, projectId = PROJECT_ID) {
      await act(async () => {
        fixture.publishProjectThreads();
        root.render(
          <AppAtomRegistryProvider>
            <TooltipProvider>
              <SidebarProvider className="h-full">
                <VibeBoardPage environmentId={environmentId} projectId={projectId} />
              </SidebarProvider>
            </TooltipProvider>
          </AppAtomRegistryProvider>,
        );
      });
    },
    async unmount() {
      await act(async () => root.unmount());
    },
  };
}

describe("VibeBoardPage", () => {
  const it = defineTest.skipIf(inBrowser);
  let originalGetAnimationsDescriptor: PropertyDescriptor | undefined;
  let patchedGetAnimations = false;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    patchedGetAnimations = false;
    originalGetAnimationsDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "getAnimations",
    );
    if (typeof Element.prototype.getAnimations !== "function") {
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
      patchedGetAnimations = true;
    }
    vi.spyOn(Date, "now").mockImplementation(() => fixture.nowMs);
    fixture.providerInstances = {};
    fixture.chatMode = "standard";
    fixture.sharedBackend = DEFAULT_SERVER_SETTINGS.sharedBackend;
    fixture.keyAccountsByEnvironment.clear();
    fixture.updateProviderSettings.mockClear();
    fixture.createClaudeAccount.mockClear();
    fixture.updateBoard.mockReset();
    fixture.updateBoard.mockImplementation(async () => ({
      _tag: "Success",
      value: makeSnapshot({}),
    }));
    fixture.refreshBoard.mockClear();
    fixture.connection = { phase: "connected" };
    fixture.retryNow.mockClear();
    fixture.startItem.mockReset();
    fixture.startItem.mockResolvedValue({ _tag: "Success" as const });
    fixture.steerItem.mockReset();
    fixture.steerItem.mockResolvedValue({
      _tag: "Success" as const,
      value: { delivery: "thread", threadId: "vibe-item:item-1" as ThreadId },
    });
    fixture.steerBoard.mockReset();
    fixture.steerBoard.mockImplementation(async (args?: unknown) => {
      const prompt =
        (args as { readonly input?: { readonly prompt?: string } } | undefined)?.input?.prompt ??
        "Clean up outdated tickets";
      const threadId = `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:run-1` as ThreadId;
      return {
        _tag: "Success" as const,
        value: {
          threadId,
          steering: {
            active: true,
            threadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: prompt,
          },
        },
      };
    });
    fixture.moveItem.mockReset();
    fixture.moveItem.mockImplementation(async (args?: unknown) => {
      const itemId =
        (args as { readonly input?: { readonly itemId?: VibeItemId } } | undefined)?.input
          ?.itemId ?? ("item-1" as VibeItemId);
      return {
        _tag: "Success" as const,
        value: { itemId, updatedAt: "2026-12-10T12:05:00.000Z" },
      };
    });
    fixture.renameTag.mockReset();
    fixture.renameTag.mockResolvedValue({ _tag: "Success" });
    fixture.autoIntake.mockReset();
    fixture.autoIntake.mockImplementation(async () => ({
      _tag: "Success" as const,
      value: { threadId: "thread-intake-1" as ThreadId },
    }));
    fixture.interruptTurn.mockReset();
    fixture.interruptTurn.mockResolvedValue({ _tag: "Success" as const });
    fixture.deployRelease.mockReset();
    fixture.deployRelease.mockResolvedValue({ _tag: "Success" as const });
    fixture.createItem.mockReset();
    fixture.createItem.mockImplementation(async () => ({ _tag: "Success" as const }));
    fixture.startProviderAccountSwitch.mockClear();
    fixture.getProviderAccountSwitch.mockClear();
    fixture.configs = new Map([[ENV_ID, { providers: [], environment: { label: "Studio Mac" } }]]);
    fixture.projects = [
      {
        environmentId: ENV_ID,
        id: PROJECT_ID,
        title: "Acme App",
        workspaceRoot: "/Users/me/acme",
        defaultModelSelection: null,
      },
    ];
    fixture.projectThreads = [];
    fixture.vcsStatusByScope.clear();
    fixture.defaultVcsStatus = null;
    fixture.vcsStatusQueries.length = 0;
    fixture.hostVitalsByEnv.clear();
    fixture.hostVitalsQueries.length = 0;
    fixture.primaryEnvironmentId = null;
    fixture.refreshVcsStatus.mockClear();
    fixture.vcsPull.mockClear();
    fixture.updateProject.mockReset();
    fixture.updateProject.mockImplementation(async () => ({ _tag: "Success" }));
    fixture.terminalOpen.mockReset();
    fixture.terminalOpen.mockImplementation(async () => ({ _tag: "Success" }));
    fixture.terminalWrite.mockReset();
    fixture.terminalWrite.mockImplementation(async () => ({ _tag: "Success" }));
    fixture.terminalClose.mockClear();
    fixture.boardTerminals = [];
    fixture.fileScripts = [];
    fixture.refreshFileScripts.mockClear();
    if (typeof window.localStorage?.removeItem === "function") {
      window.localStorage.removeItem("t3code:last-invoked-script-by-project");
      window.localStorage.removeItem("solla:vibe:autoIntakeModels");
      window.localStorage.removeItem(MOBILE_COLUMN_STORAGE_KEY);
    }
    fixture.nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  });

  afterEach(() => {
    if (patchedGetAnimations) {
      if (originalGetAnimationsDescriptor) {
        Object.defineProperty(Element.prototype, "getAnimations", originalGetAnimationsDescriptor);
      } else {
        delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
      }
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  defineTest(
    "keeps active deployments above Done and opens Deploy even with staged work",
    async () => {
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const banner = () =>
        [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Open deployments",
        );
      try {
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          await import("../../index.css");
          await page.viewport(320, 760);
        }
        const empty = makeSnapshot({ status: "paused" });
        fixture.boardResult = AsyncResult.success({ ...empty, activeDeployCount: 2 });
        await render();
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          await act(async () => page.getByRole("tab", { name: /^Staged/ }).click());
          const panel = banner()!.parentElement!;
          expect(panel.offsetWidth).toBeGreaterThan(0);
          expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
        }
        expect(banner()?.parentElement?.textContent).toContain("2 active deployments");
        expect(banner()?.parentElement?.nextElementSibling?.textContent).toContain(
          "Nothing staged yet",
        );
        const staged = makeSnapshot({
          status: "paused",
          usesWorktrees: true,
          releaseApproval: "manual",
          items: [{ ...makeItem("staged", "ready-to-release"), workspaceKind: "worktree" }],
        });
        fixture.boardResult = AsyncResult.success({ ...staged, activeDeployCount: 1 });
        await render();
        expect(banner()?.parentElement?.textContent).toContain("1 active deployment");
        expect(banner()?.parentElement?.nextElementSibling?.textContent).toContain("Item staged");
        if (inBrowser) {
          const { page, userEvent } = await import("vite-plus/test/browser");
          await act(async () => page.viewport(1280, 800));
          await render();
          expect(banner()!.offsetWidth).toBeGreaterThan(0);
          banner()!.focus();
          await act(async () => userEvent.keyboard("{Enter}"));
        } else {
          await act(async () => banner()!.click());
        }
        expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
        fixture.boardResult = AsyncResult.success({ ...staged, activeDeployCount: 0 });
        await render();
        expect(banner()).toBeUndefined();
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[aria-label="Release & Deploy"] button')!
            .click(),
        );
        if (inBrowser) expect(document.activeElement?.textContent).toContain("Merge");
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest(
    "consolidates running deployment progress once at compact width and keeps deploy chat and deployment list distinct across single and multiple active deployments",
    async () => {
      fixture.navigate.mockClear();
      const runningRelease: VibeReleaseHistoryEntry = {
        releaseId: "rel-running-1131" as VibeReleaseId,
        projectId: PROJECT_ID,
        baseBranch: "main",
        releaseVersion: "v0.1.1131",
        status: "shipped",
        autoApproved: true,
        itemIds: ["item-1" as VibeItemId],
        itemTitles: ["Shipped change"],
        landedCommits: ["abc1234567890"],
        createdAt: "2026-12-18T12:00:00.000Z",
        shippedAt: "2026-12-18T12:05:00.000Z",
        deployStatus: "running",
        deployApprovalRequired: false,
        deployThreadId: "thread-deploy-1131" as ThreadId,
        deploySummary: null,
        deployError: null,
        deployStartedAt: "2026-12-18T12:06:00.000Z",
        deployCompletedAt: null,
        deployFailureAcknowledgedAt: null,
      };
      const earlierRelease: VibeReleaseHistoryEntry = {
        ...runningRelease,
        releaseId: "rel-earlier-1130" as VibeReleaseId,
        releaseVersion: "v0.1.1130",
        createdAt: "2026-12-18T11:00:00.000Z",
        shippedAt: "2026-12-18T11:05:00.000Z",
        deployStatus: null,
        deployThreadId: null,
        deployStartedAt: null,
        blockedByNewerDeploy: true,
      };
      const otherRunningRelease: VibeReleaseHistoryEntry = {
        ...earlierRelease,
        releaseId: "rel-other-1129" as VibeReleaseId,
        releaseVersion: "v0.1.1129",
        createdAt: "2026-12-18T10:00:00.000Z",
        shippedAt: "2026-12-18T10:05:00.000Z",
        deployStatus: "running",
        deployThreadId: "thread-deploy-1129" as ThreadId,
        deployStartedAt: "2026-12-18T10:10:00.000Z",
        blockedByNewerDeploy: false,
      };

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      const assertCompactFit = (el: HTMLElement | null) => {
        expect(el).not.toBeNull();
        if (!inBrowser || !el) return;
        const box = el.getBoundingClientRect();
        expect(box.width).toBeGreaterThan(0);
        expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 1);
        const buttons = [...el.querySelectorAll<HTMLButtonElement>("button")];
        for (let i = 0; i < buttons.length; i += 1) {
          const r = buttons[i]!.getBoundingClientRect();
          expect(r.width).toBeGreaterThan(0);
          expect(r.height).toBeGreaterThan(0);
          expect(r.height).toBeLessThan(40);
          expect(r.left).toBeGreaterThanOrEqual(box.left - 1);
          expect(r.right).toBeLessThanOrEqual(box.right + 1);
          for (let j = i + 1; j < buttons.length; j += 1) {
            const other = buttons[j]!.getBoundingClientRect();
            const overlaps =
              r.left < other.right - 0.5 &&
              r.right > other.left + 0.5 &&
              r.top < other.bottom - 0.5 &&
              r.bottom > other.top + 0.5;
            expect(overlaps).toBe(false);
          }
        }
      };

      try {
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          await import("../../index.css");
          await page.viewport(375, 760);
        }

        // Pictured state 1: release row alone (activeDeployCount = 0) shows one status,
        // one spinner, (+1 earlier), no disabled Deploying… button, and both destinations.
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            deployMode: "manual",
            deployWorkflowFiles: ["scripts/deploy.sh"],
            activeDeployCount: 0,
            recentReleases: [runningRelease, earlierRelease],
          }),
        );
        await render();
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          await act(async () => page.getByRole("tab", { name: /^Staged/ }).click());
        }

        expect(container.querySelector('[data-slot="vibe-active-deployments-banner"]')).toBeNull();
        const aloneBanner = container.querySelector<HTMLElement>(
          '[data-slot="vibe-manual-deploy-banner"]',
        );
        expect(aloneBanner?.textContent).toContain("Deploying");
        expect(aloneBanner?.textContent).toContain("v0.1.1131");
        expect(aloneBanner?.textContent).toContain("(+1 earlier)");
        expect(aloneBanner?.querySelectorAll(".animate-spin").length).toBe(1);
        const aloneButtons = [
          ...(aloneBanner?.querySelectorAll<HTMLButtonElement>("button") ?? []),
        ];
        expect(aloneButtons.some((btn) => btn.textContent?.includes("Deploying…"))).toBe(false);
        expect(aloneButtons.some((btn) => btn.disabled)).toBe(false);
        expect(aloneButtons.map((btn) => btn.textContent?.trim())).toEqual([
          "Deploy chat",
          "Deployments",
        ]);
        assertCompactFit(aloneBanner);

        // Pictured state 2: both banners describe the same running deployment (activeDeployCount = 1)
        // -> collapses into the exact same single banner without a redundant "1 active deployment" row.
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            deployMode: "manual",
            deployWorkflowFiles: ["scripts/deploy.sh"],
            activeDeployCount: 1,
            recentReleases: [runningRelease, earlierRelease],
          }),
        );
        await render();

        expect(container.querySelector('[data-slot="vibe-active-deployments-banner"]')).toBeNull();
        const sameBanner = container.querySelector<HTMLElement>(
          '[data-slot="vibe-manual-deploy-banner"]',
        );
        expect(sameBanner?.querySelectorAll(".animate-spin").length).toBe(1);
        expect(sameBanner?.textContent).toContain("v0.1.1131");
        expect(sameBanner?.textContent).toContain("(+1 earlier)");
        assertCompactFit(sameBanner);

        const sameButtons = [...(sameBanner?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
        const deployChatBtn = sameButtons.find((btn) => btn.textContent?.trim() === "Deploy chat");
        const deploymentsBtn = sameButtons.find((btn) => btn.textContent?.trim() === "Deployments");
        expect(deployChatBtn).toBeDefined();
        expect(deploymentsBtn).toBeDefined();

        // Clicking Deploy chat navigates to the running release's deploy thread.
        await act(async () => deployChatBtn!.click());
        expect(fixture.navigate).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "/$environmentId/$threadId",
            params: expect.objectContaining({ threadId: "thread-deploy-1131" }),
          }),
        );

        // Clicking Deployments opens the Release & Deploy dialog on the deploy tab.
        await act(async () => deploymentsBtn!.click());
        expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[aria-label="Release & Deploy"] button')
            ?.click(),
        );

        // Multiple active deployments (activeDeployCount = 2): top banner surfaces the other
        // active deployment without conflating it with v0.1.1131, and bottom banner keeps
        // Deploying v0.1.1131 (+1 earlier) + Deploy chat without duplicating Deployments.
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            deployMode: "manual",
            deployWorkflowFiles: ["scripts/deploy.sh"],
            activeDeployCount: 2,
            recentReleases: [runningRelease, earlierRelease, otherRunningRelease],
          }),
        );
        await render();

        const otherBanner = container.querySelector<HTMLElement>(
          '[data-slot="vibe-active-deployments-banner"]',
        );
        const multiManualBanner = container.querySelector<HTMLElement>(
          '[data-slot="vibe-manual-deploy-banner"]',
        );
        expect(otherBanner?.textContent).toContain("1 other active deployment");
        expect(otherBanner?.textContent).toContain("Open deployments");
        expect(multiManualBanner?.textContent).toContain("Deploying");
        expect(multiManualBanner?.textContent).toContain("v0.1.1131");
        expect(multiManualBanner?.textContent).toContain("(+1 earlier)");
        expect(multiManualBanner?.querySelectorAll(".animate-spin").length).toBe(1);
        const multiManualButtons = [
          ...(multiManualBanner?.querySelectorAll<HTMLButtonElement>("button") ?? []),
        ];
        expect(multiManualButtons.map((btn) => btn.textContent?.trim())).toEqual(["Deploy chat"]);
        assertCompactFit(otherBanner);
        assertCompactFit(multiManualBanner);

        // Clicking Open deployments in the other-active banner opens the deploy list.
        const openDeploymentsBtn = [
          ...(otherBanner?.querySelectorAll<HTMLButtonElement>("button") ?? []),
        ].find((btn) => btn.textContent?.trim() === "Open deployments");
        expect(openDeploymentsBtn).toBeDefined();
        await act(async () => openDeploymentsBtn!.click());
        expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[aria-label="Release & Deploy"] button')
            ?.click(),
        );

        // Also verify compact desktop Done column width (1024px) in dark theme.
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          document.documentElement.classList.add("dark");
          await act(async () => page.viewport(1024, 800));
          await render();
          assertCompactFit(
            container.querySelector<HTMLElement>('[data-slot="vibe-active-deployments-banner"]'),
          );
          assertCompactFit(
            container.querySelector<HTMLElement>('[data-slot="vibe-manual-deploy-banner"]'),
          );
          document.documentElement.classList.remove("dark");
        }
      } finally {
        document.documentElement.classList.remove("dark");
        await unmount();
        container.remove();
      }
    },
  );

  it("opens Release from desktop header and mobile board menu on a folder board and exposes the Deploy model", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const header = container.querySelector("header")!;
      const desktopRelease = [...header.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Merge",
      );
      expect(desktopRelease).toBeDefined();
      await act(async () => desktopRelease!.click());
      const desktopDialog = container.querySelector(
        '[role="dialog"][aria-label="Release & Deploy"]',
      );
      expect(desktopDialog).toBeTruthy();
      await act(async () => desktopDialog?.querySelector("button")?.click());

      // Mobile three-dots menu exposes Release cleanly inside the top-right popover.
      const mobileMenuToggle = header.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-mobile-menu-toggle"]',
      )!;
      await act(async () => mobileMenuToggle.click());
      const mobileRelease = document.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-mobile-release-button"]',
      );
      expect(mobileRelease).not.toBeNull();
      await act(async () => mobileRelease!.click());
      const mobileDialog = container.querySelector(
        '[role="dialog"][aria-label="Release & Deploy"]',
      );
      expect(mobileDialog).toBeTruthy();
      await act(async () => mobileDialog?.querySelector("button")?.click());

      expect(container.querySelector("#vibe-board-model-settings")).toBeNull();
      const modelsToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-models-toggle"]',
      )!;
      await act(async () => modelsToggle.click());
      expect(container.textContent).toContain("Runs workspace and merge deployments");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("names the recovery blocker and disables manual starts for held queue items", async () => {
    const blocker: VibeItem = {
      ...makeItem("recovery", "queued"),
      mergePriority: true,
      deployRecovery: {
        releaseId: "release-fixture" as VibeReleaseHistoryEntry["releaseId"],
        targetBranch: "release/stable",
        deployThreadId: "deploy-fixture" as ThreadId,
        failedAt: "2026-12-10T11:00:00.000Z",
        manual: false,
      },
    };
    const held = makeItem("held", "queued");
    const snapshot = makeSnapshot({ items: [blocker, held], autoDequeue: false });
    fixture.boardResult = AsyncResult.success(snapshot);
    const container = document.createElement("div");
    document.body.append(container);
    const board = renderBoard(container);
    const startButton = (item: VibeItem) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="Start ${item.title}"]`);
    try {
      await board.render();
      expect(container.querySelector('[aria-label="Queue hold"]')?.textContent).toContain(
        "Priority deploy blocker · Item recovery",
      );
      expect(container.textContent).toContain(
        "It starts next. If every agent slot is busy, Vibe pauses a running ticket for it. New starts and merges wait until it finishes.",
      );
      expect(container.textContent).not.toContain("Start the blocker manually to continue.");
      expect(startButton(held)?.disabled).toBe(true);
      expect(startButton(blocker)?.disabled).toBe(false);

      // When the owner explicitly stopped the running recovery and returned it to Queue,
      // the banner explains that it stays parked until started, escalated, or decided.
      const stoppedBlocker: VibeItem = {
        ...blocker,
        deployRecovery: {
          ...blocker.deployRecovery!,
          holdStoppedAt: "2026-12-10T11:05:00.000Z",
        },
      };
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ items: [stoppedBlocker, held], autoDequeue: false }),
      );
      await board.render();
      expect(container.textContent).toContain(
        "You stopped it and returned it to Queue. Start or escalate it to resume, or decide on the hold.",
      );
      expect(startButton(held)?.disabled).toBe(true);
      expect(startButton(stoppedBlocker)?.disabled).toBe(false);

      fixture.boardResult = AsyncResult.success({ ...snapshot, pendingInterrupts: true });
      await board.render();
      expect(container.textContent).toContain("Waiting for the interrupted chats to stop.");
      expect(startButton(blocker)?.disabled).toBe(true);
    } finally {
      await board.unmount();
      container.remove();
    }
  });

  it("refreshes the board subscription after a failed load and shows balanced update guidance", async () => {
    fixture.boardResult = AsyncResult.fail(new Error("Connection lost"));
    const container = document.createElement("div");
    const board = renderBoard(container);
    try {
      await board.render();
      expect(container.textContent).toContain("Could not load Vibe board");
      expect(container.textContent).toContain(
        "Connection lost. Either this app or the host running this project may need an update. Make sure both are updated and connected.",
      );
      expect(container.textContent).not.toContain(
        "make sure Solla Code on that machine is updated",
      );
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Retry",
      );
      expect(retry).toBeDefined();
      await act(async () => retry?.click());
      expect(fixture.refreshBoard).toHaveBeenCalledOnce();
    } finally {
      await board.unmount();
    }
  });

  describe("panels requested by a link", () => {
    const composer = () =>
      [...document.querySelectorAll('[role="dialog"]')].find((dialog) =>
        dialog.querySelector('[role="tab"]'),
      );
    const settings = (container: HTMLElement) =>
      container.querySelector("#vibe-board-model-settings");

    /** Stands in for the route: drops the action once the board says it is consumed. */
    function linkedBoard(container: HTMLElement, action: VibeBoardAction | undefined) {
      const root = createRoot(container);
      let requestedAction = action;
      const onActionConsumed = vi.fn(() => {
        requestedAction = undefined;
      });
      return {
        onActionConsumed,
        render: () =>
          act(async () =>
            root.render(
              <StrictMode>
                <TooltipProvider>
                  <SidebarProvider className="h-full">
                    <VibeBoardPage
                      environmentId={ENV_ID}
                      projectId={PROJECT_ID}
                      requestedAction={requestedAction}
                      onActionConsumed={onActionConsumed}
                    />
                  </SidebarProvider>
                </TooltipProvider>
              </StrictMode>,
            ),
          ),
        unmount: () => act(async () => root.unmount()),
      };
    }

    it.each([
      { action: "new-request", loaded: false },
      { action: "new-request", loaded: true },
      { action: undefined, loaded: true },
    ] as const)(
      "opens only what $action asks for (board already loaded: $loaded)",
      async ({ action, loaded }) => {
        const container = document.body.appendChild(document.createElement("div"));
        const board = linkedBoard(container, action);
        const expectPanels = (open: VibeBoardAction | undefined) => {
          expect(composer() !== undefined).toBe(open === "new-request");
          expect(settings(container)).toBeNull();
        };
        try {
          if (!loaded) {
            fixture.boardResult = AsyncResult.initial(true);
            await board.render();
            expectPanels(undefined);
            expect(board.onActionConsumed).not.toHaveBeenCalled();
          }
          fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));
          await board.render();
          expectPanels(action);
          if (action === undefined) expect(board.onActionConsumed).not.toHaveBeenCalled();
          else expect(board.onActionConsumed).toHaveBeenCalled();

          if (action === "new-request") {
            const mode = composer()!.querySelector('[role="tab"][aria-selected="true"]');
            expect(mode?.textContent).toContain("Auto");

            // Closing it sticks when the board updates again.
            const calls = board.onActionConsumed.mock.calls.length;
            await act(async () =>
              composer()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(),
            );
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({ status: "paused", items: [] }),
            );
            await board.render();
            await vi.waitFor(() => expectPanels(undefined));
            expect(board.onActionConsumed).toHaveBeenCalledTimes(calls);
          }
        } finally {
          await board.unmount();
          container.remove();
        }
      },
    );
  });

  describe("connection to the board's environment", () => {
    const unreachableCard = (container: HTMLElement) =>
      container.querySelector('[data-testid="vibe-board-connection-state"]');
    const liveDataChip = (container: HTMLElement) =>
      container.querySelector<HTMLElement>('[data-testid="vibe-live-data-chip"]');

    beforeEach(() => {
      // A faked Date moves with the faked timers, starting at the file's fixed clock.
      vi.useFakeTimers({ now: fixture.nowMs, toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function connectionScript(board: ReturnType<typeof renderBoard>) {
      const advance = async (ms: number) => {
        fixture.nowMs += ms;
        await act(async () => {
          vi.advanceTimersByTime(ms);
        });
        expect(Date.now()).toBe(fixture.nowMs);
      };
      const setConnection = async (connection: typeof fixture.connection) => {
        fixture.connection = connection;
        await board.render();
      };
      return {
        advance,
        setConnection,
        drop: () => setConnection({ phase: "reconnecting", lostConnectionAt: fixture.nowMs }),
        restore: () => setConnection({ phase: "connected" }),
      };
    }

    it("shows a link that keeps dropping before the first snapshot within 10 s instead of loading forever", async () => {
      // The subscription restarts on every reconnect and never settles or fails.
      fixture.boardResult = AsyncResult.initial(true);
      const container = document.createElement("div");
      const board = renderBoard(container);
      const link = connectionScript(board);
      try {
        await board.render();
        expect(container.textContent).toContain("Loading Vibe board…");

        // Every drop is shorter than the 3 s connection-loss delay, so no
        // single drop is enough to show; the pattern is.
        for (let flap = 0; flap < 2; flap += 1) {
          await link.drop();
          await link.advance(2_000);
          await link.restore();
          await link.advance(2_000);
        }
        expect(fixture.nowMs - Date.parse("2026-12-10T12:00:00.000Z")).toBe(8_000);
        expect(unreachableCard(container)).toBeNull();
        expect(container.textContent).toContain("Loading Vibe board…");

        await link.drop();
        await link.advance(1_000);
        await link.restore();
        await link.advance(1_000);
        // 10 s after the first drop, while the link happens to be up.
        expect(unreachableCard(container)).not.toBeNull();
        expect(container.textContent).not.toContain("Loading Vibe board…");
        expect(container.textContent).toContain("Reconnecting to Studio Mac…");
        expect(container.textContent).toContain("The connection to Studio Mac keeps dropping.");

        // Held while the link keeps flapping: no flashing back to "Loading".
        await link.drop();
        await link.advance(500);
        await link.restore();
        await link.advance(5_000);
        expect(unreachableCard(container)).not.toBeNull();

        const clickRetry = async () => {
          const retry = [...container.querySelectorAll("button")].find(
            (button) => button.textContent === "Retry",
          );
          await act(async () => retry?.click());
        };
        // While the link is up, Retry only asks for the board again:
        // reconnecting would drop the live session.
        await clickRetry();
        expect(fixture.refreshBoard).toHaveBeenCalledOnce();
        expect(fixture.retryNow).not.toHaveBeenCalled();
        await link.drop();
        await clickRetry();
        expect(fixture.refreshBoard).toHaveBeenCalledTimes(2);
        expect(fixture.retryNow).toHaveBeenCalledWith(ENV_ID);
        await link.restore();

        fixture.boardResult = AsyncResult.success(
          makeSnapshot({ items: [makeItem("arrived", "queued")] }),
        );
        await board.render();
        expect(unreachableCard(container)).toBeNull();
        expect(container.textContent).toContain("Item arrived");
        expect(liveDataChip(container)).toBeNull();
      } finally {
        await board.unmount();
      }
    });

    it("says it is still waiting, without blaming the link, when a connected computer is slow", async () => {
      fixture.boardResult = AsyncResult.initial(true);
      fixture.connection = { phase: "connecting" };
      const container = document.createElement("div");
      const board = renderBoard(container);
      const link = connectionScript(board);
      try {
        await board.render();
        await link.advance(1_000);
        await link.restore();
        await link.advance(8_900);
        expect(unreachableCard(container)).toBeNull();
        await link.advance(100);
        expect(unreachableCard(container)?.getAttribute("data-status")).toBe("waiting");
        expect(container.textContent).toContain("Still waiting for Studio Mac");
        expect(container.textContent).toContain("Studio Mac hasn't sent the board yet.");
        expect(container.textContent).not.toContain("Reconnecting");
      } finally {
        await board.unmount();
      }
    });

    it("shows an environment that stays down after the shared 3 s delay, and a failed one at once", async () => {
      fixture.boardResult = AsyncResult.initial(true);
      const container = document.createElement("div");
      const board = renderBoard(container);
      const link = connectionScript(board);
      try {
        await board.render();
        await link.drop();
        await link.advance(2_900);
        expect(unreachableCard(container)).toBeNull();
        await link.advance(100);
        expect(unreachableCard(container)).not.toBeNull();
        expect(container.textContent).toContain(
          "The board loads as soon as Studio Mac is reachable again.",
        );

        await board.unmount();
        fixture.connection = { phase: "error" };
        const failed = renderBoard(container);
        await failed.render();
        expect(container.textContent).toContain("Couldn't connect to Studio Mac");
        await failed.unmount();
      } finally {
        await board.unmount();
      }
    });

    it("keeps a received board through a reconnect, marked out of date until the next snapshot", async () => {
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ items: [makeItem("first", "queued")] }),
      );
      const container = document.createElement("div");
      const board = renderBoard(container);
      const link = connectionScript(board);
      try {
        await board.render();
        expect(liveDataChip(container)).toBeNull();

        await link.drop();
        await link.advance(2_900);
        expect(liveDataChip(container)).toBeNull();
        await link.advance(100);
        expect(liveDataChip(container)?.dataset.status).toBe("stale");
        expect(liveDataChip(container)?.getAttribute("aria-label")).toBe(
          "Out of date. Reconnecting to Studio Mac… Show connection details.",
        );
        expect(container.textContent).toContain("Item first");
        expect(unreachableCard(container)).toBeNull();

        // Reconnected, but nothing newer has arrived yet: still out of date.
        await link.restore();
        await link.advance(1_000);
        expect(liveDataChip(container)?.dataset.status).toBe("stale");

        fixture.boardResult = AsyncResult.success(
          makeSnapshot({ items: [makeItem("first", "queued"), makeItem("second", "queued")] }),
        );
        await board.render();
        expect(container.textContent).toContain("Item second");
        expect(liveDataChip(container)?.dataset.status).toBe("updated");
        expect(liveDataChip(container)?.textContent).toContain("Up to date");

        await link.advance(3_900);
        expect(liveDataChip(container)?.dataset.status).toBe("updated");
        await link.advance(100);
        expect(liveDataChip(container)).toBeNull();
      } finally {
        await board.unmount();
      }
    });
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the unreachable card and the out-of-date chip compact in light and dark at phone and desktop widths",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const hadDark = document.documentElement.classList.contains("dark");
      const board = renderBoard(container);
      const expectNoHorizontalOverflow = () =>
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
      try {
        for (const dark of [false, true]) {
          document.documentElement.classList.toggle("dark", dark);
          for (const [width, height] of [
            [375, 760],
            [1280, 800],
          ] as const) {
            await page.viewport(width, height);

            // No snapshot, and the computer stopped retrying: shown at once.
            fixture.boardResult = AsyncResult.initial(true);
            fixture.connection = { phase: "error" };
            await board.render();
            const card = container.querySelector<HTMLElement>(
              '[data-testid="vibe-board-connection-state"]',
            );
            if (!card) throw new Error("Missing unreachable card");
            expect(card.textContent).toContain("Couldn't connect to Studio Mac");
            const retry = [...card.querySelectorAll("button")].find(
              (button) => button.textContent === "Retry",
            );
            if (!retry) throw new Error("Missing Retry");
            const retryRect = retry.getBoundingClientRect();
            expect(retryRect.height).toBeLessThanOrEqual(36);
            expect(retryRect.left).toBeGreaterThanOrEqual(0);
            expect(retryRect.right).toBeLessThanOrEqual(width);
            expect(getComputedStyle(card.querySelector("svg")!).animationName).toBe("none");
            expectNoHorizontalOverflow();

            // A snapshot on screen while the link has been down for 5 s.
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({ items: [makeItem("kept", "queued")] }),
            );
            fixture.connection = { phase: "reconnecting", lostConnectionAt: fixture.nowMs - 5_000 };
            await board.render();
            await board.render();
            const chip = [
              ...container.querySelectorAll<HTMLElement>('[data-testid="vibe-live-data-chip"]'),
            ].find((element) => element.getBoundingClientRect().width > 0);
            if (!chip) throw new Error("Missing visible out-of-date chip");
            expect(chip.dataset.status).toBe("stale");
            const chipRect = chip.getBoundingClientRect();
            const header = container.querySelector<HTMLElement>(
              '[data-slot="vibe-project-header"]',
            )!;
            const headerRect = header.getBoundingClientRect();
            if (width < 768) {
              // Phone header controls share one 28px outlined size (index.css).
              const neighbor = chip.parentElement!.querySelector<HTMLElement>(
                'button:not([data-testid="vibe-live-data-chip"])',
              )!;
              expect(chipRect.height).toBe(neighbor.getBoundingClientRect().height);
              expect(Math.abs(chipRect.top - neighbor.getBoundingClientRect().top)).toBeLessThan(1);
            } else {
              expect(chipRect.height).toBeLessThanOrEqual(24);
            }
            expect(chipRect.top).toBeGreaterThanOrEqual(headerRect.top);
            expect(chipRect.bottom).toBeLessThanOrEqual(headerRect.bottom);
            expect(chipRect.right).toBeLessThanOrEqual(width);
            expect(container.textContent).toContain("Item kept");
            expectNoHorizontalOverflow();

            // The details popover fits the viewport and offers Retry.
            await act(async () => chip.click());
            await vi.waitFor(() => {
              if (!document.querySelector('[data-slot="popover-popup"]')) throw new Error("closed");
            });
            const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
            const popupRect = popup.getBoundingClientRect();
            expect(popupRect.left).toBeGreaterThanOrEqual(0);
            expect(popupRect.right).toBeLessThanOrEqual(width);
            expect(popup.textContent).toContain("Reconnecting to Studio Mac…");
            expect(
              [...popup.querySelectorAll("button")].map((button) => button.textContent),
            ).toEqual(["Retry", "Connections"]);
            await act(async () => chip.click());

            // Fresh data: "Up to date" keeps the chip's size, then leaves.
            fixture.connection = { phase: "connected" };
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({ items: [makeItem("kept", "queued"), makeItem("fresh", "queued")] }),
            );
            await board.render();
            const updated = [
              ...container.querySelectorAll<HTMLElement>('[data-testid="vibe-live-data-chip"]'),
            ].find((element) => element.getBoundingClientRect().width > 0);
            if (!updated) throw new Error("Missing visible up-to-date chip");
            expect(updated.dataset.status).toBe("updated");
            expect(updated.getBoundingClientRect().height).toBe(chipRect.height);
            expectNoHorizontalOverflow();

            // A connected computer that has not sent the board: neutral, no blame.
            await board.unmount();
            Object.assign(board, renderBoard(container));
            fixture.boardResult = AsyncResult.initial(true);
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            try {
              await board.render();
              fixture.nowMs += 10_000;
              await act(async () => {
                vi.advanceTimersByTime(10_000);
              });
            } finally {
              vi.useRealTimers();
            }
            const waiting = container.querySelector<HTMLElement>(
              '[data-testid="vibe-board-connection-state"]',
            );
            expect(waiting?.dataset.status).toBe("waiting");
            expectNoHorizontalOverflow();
            fixture.nowMs -= 10_000;
            await board.unmount();
            Object.assign(board, renderBoard(container));
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        await board.unmount();
        container.remove();
      }
    },
  );

  it("keeps the board identity separate from a populated mobile action strip", async () => {
    const snapshot = makeSnapshot({
      items: [
        { ...makeItem("tagged", "needs-you"), tags: ["responsive" as VibeTag] },
        makeItem("untagged", "queued"),
      ],
    });
    const failedSnapshot = {
      ...snapshot,
      usesWorktrees: true,
      board: {
        ...snapshot.board,
        modelSelection: { instanceId: "codex" as ProviderInstanceId, model: "fixture-model" },
      },
      recentReleases: [
        {
          releaseId: "release-1" as VibeReleaseHistoryEntry["releaseId"],
          projectId: PROJECT_ID,
          releaseVersion: "v1.0.0",
          baseBranch: "main",
          status: "shipped",
          autoApproved: false,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt: snapshot.board.createdAt,
          shippedAt: snapshot.board.updatedAt,
          deployStatus: "failed",
          deployThreadId: null,
          deploySummary: null,
          deployError: "Fixture deploy failed",
          deployStartedAt: null,
          deployCompletedAt: null,
          deployFailureAcknowledgedAt: null,
        } satisfies VibeReleaseHistoryEntry,
      ],
    } satisfies VibeBoardSnapshot;
    const firstFailure = failedSnapshot.recentReleases[0]!;
    const secondFailure = {
      ...firstFailure,
      releaseId: "release-2" as VibeReleaseHistoryEntry["releaseId"],
    };
    failedSnapshot.recentReleases.push(secondFailure);
    fixture.boardResult = AsyncResult.success(failedSnapshot);

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const header = container.querySelector("header")!;
      const heading = header.querySelector("h1")!;
      const status = header.querySelector('[data-testid="vibe-board-status-badge"]')!;
      const statusLight = header.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-status-light"]',
      )!;
      expect(heading.textContent).toBe("Acme App");
      expect(heading.parentElement?.contains(status)).toBe(false);
      expect(header.querySelectorAll("h1")).toHaveLength(1);
      expect(header.querySelectorAll('[data-testid="vibe-board-status-badge"]')).toHaveLength(1);
      expect(statusLight).not.toBeNull();

      // Tapping the mobile status light opens a status details popover with telemetry and contextual deploy alert.
      await act(async () => statusLight.click());
      const statusPopover = document.querySelector<HTMLElement>(
        '[data-testid="vibe-board-status-popover"]',
      )!;
      expect(statusPopover).not.toBeNull();
      expect(statusPopover.textContent).toContain("Board held");
      expect(statusPopover.textContent).toContain("Deploy failed");
      expect(statusPopover.textContent).toContain("View deploy failure");
      // Status light popover does not duplicate Pause/Resume controls from the three-dots menu.
      expect(statusPopover.querySelector('button[aria-label="Pause Vibe board"]')).toBeNull();
      await act(async () => statusLight.click());

      const findButton = (label: string, root: ParentNode = header) =>
        Array.from(root.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === label,
        )!;
      const mobileMenuToggle = header.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-mobile-menu-toggle"]',
      )!;
      expect(mobileMenuToggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector("#vibe-board-mobile-menu")).toBeNull();

      // Consolidated mobile three-dots menu exposes primary actions, Filter, Settings, and Host status without duplicates or retired Auto-tag controls.
      await act(async () => mobileMenuToggle.click());
      expect(mobileMenuToggle.getAttribute("aria-expanded")).toBe("true");
      const mobileMenu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
      expect(mobileMenu).not.toBeNull();
      expect(mobileMenu.querySelector('button[aria-label="Auto-tag untagged items"]')).toBeNull();
      expect(
        mobileMenu.querySelectorAll('button[role="switch"][aria-label="Toggle automatic dequeue"]'),
      ).toHaveLength(1);

      await act(async () =>
        mobileMenu
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-filter-button"]')!
          .click(),
      );
      const sheet = document.querySelector('[data-slot="dialog-popup"]')!;
      const tag = Array.from(sheet.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "responsive1",
      )!;
      await act(async () => tag.click());
      expect(tag.getAttribute("aria-pressed")).toBe("true");
      await act(async () =>
        Array.from(sheet.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Done")!
          .click(),
      );

      await act(async () => mobileMenuToggle.click());
      const openMobileMenu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
      expect(
        openMobileMenu.querySelector('[data-testid="vibe-board-mobile-filter-button"]')
          ?.textContent,
      ).toMatch(/Filter\s*1/);
      const models = openMobileMenu.querySelector<HTMLButtonElement>(
        '[aria-label="Models and board settings"]',
      )!;
      expect(models.getAttribute("aria-expanded")).toBe("false");
      expect(
        openMobileMenu.querySelector('[data-testid="background-limit-notice"]'),
      ).not.toBeNull();
      await act(async () => models.click());
      expect(
        container.querySelector(
          '#vibe-board-model-settings [data-testid="background-limit-notice"]',
        ),
      ).not.toBeNull();
      // Auto-dequeue, agents, and target grade are not duplicated inside the models drawer.
      expect(
        container.querySelector('#vibe-board-model-settings button[role="switch"]'),
      ).toBeNull();
      const reset = container.querySelector<HTMLButtonElement>(
        '[aria-label="Reset Builder to project default model"]',
      )!;
      await act(async () => reset.click());
      await act(async () => mobileMenuToggle.click());
      const menuWithDirty = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
      expect(
        menuWithDirty.querySelector('[aria-label="Models and board settings"]')?.textContent,
      ).toMatch(/Models & settings\s*1/);
      expect(
        header.querySelector('[data-testid="vibe-board-mobile-menu-indicator"]'),
      ).not.toBeNull();
      const columns = container.querySelector('[aria-label="Board columns"]')!;
      expect(columns.textContent).toContain("Needs you");
      expect(columns.classList.contains("flex-nowrap")).toBe(true);
      expect(columns.classList.contains("overflow-x-auto")).toBe(true);

      await act(async () => findButton("MergeDeploy failed").click());
      expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
      const releaseAlertButtons = () =>
        [...document.querySelectorAll("button")].filter(
          (button) =>
            button.textContent?.includes("Deploy failed") && button.textContent?.includes("Merge"),
        );
      // Desktop header Release button shows Deploy failed (and mobile menu when open).
      expect(releaseAlertButtons().length).toBeGreaterThanOrEqual(1);

      const acknowledge = (entry: VibeReleaseHistoryEntry) => ({
        ...entry,
        deployFailureAcknowledgedAt: "2026-12-10T10:08:00.000Z",
      });
      fixture.boardResult = AsyncResult.success({
        ...failedSnapshot,
        recentReleases: [acknowledge(firstFailure), secondFailure],
      });
      await render();
      expect(releaseAlertButtons().length).toBeGreaterThanOrEqual(1);

      fixture.boardResult = AsyncResult.success({
        ...failedSnapshot,
        recentReleases: [acknowledge(firstFailure), acknowledge(secondFailure)],
      });
      await render();
      expect(releaseAlertButtons()).toHaveLength(0);

      const active = { ...firstFailure, deployStatus: "running" as const };
      for (const deployStatus of ["failed", "succeeded", null] as const) {
        fixture.boardResult = AsyncResult.success({ ...failedSnapshot, recentReleases: [active] });
        await render();
        expect(container.textContent).toContain("Open deployments");
        fixture.boardResult = AsyncResult.success({
          ...failedSnapshot,
          recentReleases: [{ ...active, deployStatus }],
        });
        await render();
        expect(container.textContent).not.toContain("Open deployments");
      }
      fixture.boardResult = AsyncResult.success({
        ...failedSnapshot,
        activeDeployCount: 0,
        recentReleases: [active],
      });
      await render();
      expect(container.textContent).not.toContain("Open deployments");

      fixture.boardResult = AsyncResult.success({
        ...failedSnapshot,
        failedDeployCount: 0,
        activeDeployCount: 1,
        recentReleases: [],
      });
      await render();
      expect(header.textContent?.match(/Deploying/g)).toHaveLength(1);
      const deployingBadge = header.querySelector<HTMLButtonElement>(
        'button[data-testid="vibe-board-status-badge"]',
      );
      expect(deployingBadge).not.toBeNull();
      expect(deployingBadge?.textContent?.trim()).toBe("Deploying");
      const releaseButtonsDuringDeploy = [...header.querySelectorAll("button")].filter((button) =>
        button.textContent?.includes("Merge"),
      );
      expect(releaseButtonsDuringDeploy).toHaveLength(1);
      for (const button of releaseButtonsDuringDeploy) {
        expect(button.textContent).not.toContain("Deploying");
      }
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[role="dialog"][aria-label="Release & Deploy"] button')
          ?.click();
      });
      expect(container.querySelector('[role="dialog"][aria-label="Release & Deploy"]')).toBeNull();
      await act(async () => deployingBadge!.click());
      expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[role="dialog"][aria-label="Release & Deploy"] button')
          ?.click();
      });
      // Mobile status light also opens Release & Deploy on the Deploy tab via its contextual popover action.
      await act(async () => statusLight.click());
      const deployPopover = document.querySelector<HTMLElement>(
        '[data-testid="vibe-board-status-popover"]',
      )!;
      expect(deployPopover.textContent).toContain("Deploying");
      const openDeploymentsBtn = findButton("Open deployments", deployPopover);
      await act(async () => openDeploymentsBtn.click());
      expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest("stages, reverts, applies and reopens the five Codex roles", async () => {
    const instanceId = ProviderInstanceId.make("codex");
    const previous = ["old-builder", "old-advisor", "old-reviewer", "old-release", "old-deploy"];
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [
        astraModel,
        ...previous.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
      ],
      slashCommands: [],
      skills: [],
    };
    fixture.configs.set(ENV_ID, { providers: [provider], environment: { label: "Studio Mac" } });
    const snapshot = makeSnapshot({});
    const deployWorkspaceRoot = "/workspace/first";
    fixture.boardResult = AsyncResult.success({
      ...snapshot,
      deployWorkspaceRoot,
      board: {
        ...snapshot.board,
        modelSelection: { instanceId, model: "old-builder" },
        advisorModelSelection: { instanceId, model: "old-advisor" },
        reviewerModelSelection: { instanceId, model: "old-reviewer" },
        releaseModelSelection: { instanceId, model: "old-release" },
        deployModelSelection: { instanceId, model: "old-deploy" },
      },
    });
    const medium = expectedAstra("medium");
    const roles = {
      modelSelection: medium,
      advisorModelSelection: expectedAstra("high"),
      reviewerModelSelection: medium,
      releaseModelSelection: medium,
      deployModelSelection: medium,
    };
    const saved = { ...snapshot, deployWorkspaceRoot, board: { ...snapshot.board, ...roles } };
    fixture.updateBoard.mockResolvedValueOnce({ _tag: "Success", value: saved });
    const container = document.createElement("div");
    container.style.height = "100dvh";
    document.body.append(container);
    let view = renderBoard(container);
    const open = async () => {
      await view.render();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')!
          .click(),
      );
    };
    const button = (name: string) =>
      [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
    const click = (name: string) => act(async () => button(name)!.click());
    const expectPrevious = () => {
      for (const model of previous) expect(container.textContent).toContain(model);
    };
    try {
      await open();
      expectPrevious();
      if (inBrowser) {
        const { userEvent } = await import("vite-plus/test/browser");
        await act(async () => {
          button("Codex")!.focus();
          await userEvent.keyboard("{Enter}");
        });
      } else {
        await click("Codex");
      }
      expect(container.textContent).toContain("5 roles modified");
      expect(button("Codex")?.getAttribute("aria-pressed")).toBe("true");
      await click("Revert");
      expectPrevious();
      expect(button("Codex")?.getAttribute("aria-pressed")).toBe("false");
      await click("Codex");
      expect(fixture.updateBoard).not.toHaveBeenCalled();
      await click("Apply all");
      expect(fixture.updateBoard).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, ...roles, expectedWorkspaceRoot: deployWorkspaceRoot },
      });
      await view.unmount();
      fixture.boardResult = AsyncResult.success(saved);
      view = renderBoard(container);
      await open();
      expect(button("Codex")?.getAttribute("aria-pressed")).toBe("true");
      expect(button("Revert")).toBeUndefined();
      for (const role of ["builder", "advisor", "reviewer", "release", "deploy"]) {
        const card = container.querySelector(
          `[data-slot="vibe-role-model-card"][data-role="${role}"]`,
        );
        expect(card?.textContent).toContain("GPT-6.3 Astra");
        expect(card?.textContent).toContain(role === "advisor" ? "high" : "medium");
        expect(card?.textContent).toContain("Standard");
      }
      const resetDeploy = container.querySelector<HTMLButtonElement>(
        '[aria-label="Reset Deploy Agent to match Merge model"]',
      )!;
      await act(async () => resetDeploy.click());
      expect(button("Codex")?.getAttribute("aria-pressed")).toBe("false");
      await click("Codex");
      expect(button("Revert")).toBeUndefined();
      expect(fixture.updateBoard).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      container.remove();
    }
  });

  it("binds a pending Deploy model reset to the directory where the draft was made", async () => {
    const snapshot = makeSnapshot({});
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
    const renderDirectory = (path: string) => {
      fixture.boardResult = AsyncResult.success({
        ...snapshot,
        deployWorkspaceRoot: path,
        board: { ...snapshot.board, deployModelSelection: selection },
      });
      return render();
    };
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const apply = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Apply",
      );
    try {
      await renderDirectory("/workspace/first");
      const modelsToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-models-toggle"]',
      )!;
      await act(async () => modelsToggle.click());
      const reset = container.querySelector<HTMLButtonElement>(
        '[aria-label="Reset Deploy Agent to match Merge model"]',
      );
      expect(reset).not.toBeNull();
      await act(async () => reset?.click());
      expect(apply()).toBeDefined();
      await renderDirectory("/workspace/second");
      expect(apply()).toBeUndefined();
      expect(fixture.updateBoard).not.toHaveBeenCalled();
      await renderDirectory("/workspace/first");
      await act(async () => apply()?.click());
      expect(fixture.updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployModelSelection: null,
          expectedWorkspaceRoot: "/workspace/first",
        },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("moves focus and selection between linked mobile column panels", async () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query === "(max-width: 767px)"
        ? {
            ...matchMedia(query),
            matches: true,
            addEventListener: () => {},
            removeEventListener: () => {},
          }
        : matchMedia(query),
    );
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [makeItem("attention", "needs-you")] }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const tabs = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Board columns"] [role="tab"]',
        ),
      ];
      const queue = tabs[0]!;
      const needsYou = tabs[1]!;
      expect(tabs.filter((tab) => tab.tabIndex === 0)).toEqual([queue]);
      queue.focus();
      await act(async () =>
        queue.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
      );
      expect(document.activeElement).toBe(needsYou);
      expect(tabs.filter((tab) => tab.tabIndex === 0)).toEqual([needsYou]);
      expect(needsYou.getAttribute("aria-selected")).toBe("true");
      const panel = document.getElementById(needsYou.getAttribute("aria-controls")!)!;
      expect(panel.getAttribute("role")).toBe("tabpanel");
      expect(panel.getAttribute("aria-labelledby")).toBe(needsYou.id);
      await act(async () =>
        needsYou.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
      );
      expect(document.activeElement).toBe(tabs.at(-1));
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("returns focus to the filter sheet and keeps a renamed custom tag selected", async () => {
    const tag = "LongCustomTagForNarrowViewports" as VibeTag;
    const renamed = "Client layouts" as VibeTag;
    const item = makeItem("tagged", "queued");
    const initial = makeSnapshot({ items: [{ ...item, tags: [tag] }] });
    const snapshot: VibeBoardSnapshot = {
      ...initial,
      board: { ...initial.board, tagStyles: { [`tag:${tag.toLowerCase()}`]: { color: "sky" } } },
    };
    fixture.boardResult = AsyncResult.success(snapshot);
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const buttonWithText = (root: ParentNode, text: string) =>
      Array.from(root.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === text,
      )!;

    try {
      await render();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-menu-toggle"]')!
          .click(),
      );
      const mobileMenu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
      await act(async () =>
        mobileMenu
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-filter-button"]')!
          .click(),
      );
      const sheet = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;
      const toggle = buttonWithText(sheet, `${tag}1`);
      // Inline tag edit buttons are hidden on touch filter pills until Edit styles is toggled.
      expect(sheet.querySelector(`[aria-label="Edit ${tag} tag"]`)).toBeNull();
      await act(async () => buttonWithText(sheet, "Edit styles").click());
      const pencil = sheet.querySelector<HTMLButtonElement>(`[aria-label="Edit ${tag} tag"]`)!;
      await act(async () => toggle.click());
      await act(async () => {
        pencil.focus();
        pencil.click();
      });
      const editor = () =>
        Array.from(document.querySelectorAll('[data-slot="dialog-popup"]')).find((dialog) =>
          dialog.querySelector("#vibe-edit-tag-name"),
        )!;
      await act(async () => buttonWithText(editor(), "Cancel").click());
      expect(document.activeElement).toBe(pencil);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");

      await act(async () => pencil.click());
      const input = editor().querySelector<HTMLInputElement>("#vibe-edit-tag-name")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          renamed,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      let completeRename!: () => void;
      fixture.renameTag.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeRename = () => resolve({ _tag: "Success" });
          }),
      );
      await act(async () => buttonWithText(editor(), "Save").click());
      expect(fixture.renameTag).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, fromTag: tag, toTag: renamed, color: "sky" },
      });

      fixture.boardResult = AsyncResult.success({
        ...snapshot,
        items: [{ ...item, tags: [renamed] }],
      });
      await render();
      expect(pencil.isConnected).toBe(false);
      const replacement = sheet.querySelector(`[aria-label="Edit ${renamed} tag"]`);
      expect(replacement).not.toBeNull();
      await act(async () => completeRename());
      expect(document.activeElement).toBe(buttonWithText(sheet, "Done"));
      expect(buttonWithText(sheet, `${renamed}1`).getAttribute("aria-pressed")).toBe("true");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("reserves the bottom safe area outside the scrollport shared by all five mobile columns", async () => {
    const items = [
      makeItem("queued", "queued"),
      makeItem("needs-you", "needs-you"),
      makeItem("working", "working"),
      makeItem("reviewing", "reviewing"),
      { ...makeItem("shipped", "done"), workspaceKind: "worktree" as const },
    ];
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items }),
      usesWorktrees: true,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const buttons = Array.from(container.querySelectorAll("button"));
      const columnContent = [
        "Item queued",
        "Item needs-you",
        "Item working",
        "Item reviewing",
        "Merged archive (1)",
      ];
      const scrollport = container.querySelector(boardScrollportSelector);
      expect(scrollport).not.toBeNull();
      expect(scrollport?.parentElement?.classList.contains("max-md:pb-safe")).toBe(true);
      for (const label of columnContent) {
        const button = buttons.find((button) => button.textContent?.startsWith(label));
        expect(button?.closest(".overflow-y-auto"), label).toBe(scrollport);
        expect(button?.closest('[class~="md:overflow-y-auto"]'), label).toBeTruthy();
      }
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser).each([767, 768, 769, 840, 1280])(
    "keeps board scrolling below the collapsed sidebar controls at %i px",
    async (width) => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      await page.viewport(width, 720);
      fixture.boardResult = AsyncResult.success(makeSnapshot({}));
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const root = createRoot(container);
      try {
        for (const open of [false, true, false]) {
          await act(async () =>
            root.render(
              <TooltipProvider>
                <SidebarProvider open={open} className="h-full">
                  <VibeBoardPage environmentId={ENV_ID} projectId={PROJECT_ID} />
                </SidebarProvider>
              </TooltipProvider>,
            ),
          );
          const scrollport = container.querySelector('[data-slot="vibe-board-scrollport"]')!;
          const top = scrollport.getBoundingClientRect().top;
          expect(top).toBeCloseTo(width >= 768 && !open ? 52 : 0, 0);
        }
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry clips cards in every column during scrolling",
    async () => {
      const tabs = [
        ["Queue", "queued"],
        ["Needs you", "needs-you"],
        ["In progress", "working"],
        ["In review", "reviewing"],
        ["Staged", "done"],
      ] as const;
      const items = tabs.flatMap(([, status]) =>
        Array.from({ length: 28 }, (_, index) => ({
          ...makeItem(`${status}-${index}`, status),
          description: "An example request with enough text to show where a card gets clipped.",
          position: index,
        })),
      );
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items }));
      const { page } = await import("vite-plus/test/browser");
      await page.viewport(430, 932);
      const restore = await simulateBottomSafeArea();
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        await render();
        for (const [label, status] of tabs) {
          const tab = Array.from(
            container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
          ).find((button) => button.firstElementChild?.textContent === label);
          if (!tab) throw new Error(`Missing ${label} tab`);
          await act(async () => tab.click());
          const target = Array.from(container.querySelectorAll("button")).find((button) =>
            button.textContent.startsWith(`Item ${status}-8`),
          );
          const scrollport = target?.closest<HTMLElement>(boardScrollportSelector);
          if (!target || !scrollport) throw new Error(`Missing ${label} scroll fixture`);
          const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
          expect(panel?.contains(target)).toBe(true);
          expect(target.closest(".overflow-y-auto")).toBe(scrollport);
          expect(getComputedStyle(scrollport).overflowY).toBe("auto");
          expect(getComputedStyle(scrollport.parentElement!).overflowY).toBe("hidden");
          expectSafeScrollport(scrollport, target);
        }
      } finally {
        await unmount();
        container.remove();
        restore();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the Done archive control above the gesture area",
    async () => {
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ items: [{ ...makeItem("shipped", "done"), workspaceKind: "worktree" }] }),
        usesWorktrees: true,
      });
      const { page } = await import("vite-plus/test/browser");
      await page.viewport(430, 932);
      const restore = await simulateBottomSafeArea();
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        await render();
        await act(async () => page.getByRole("tab", { name: /^Staged/ }).click());
        const view = page.getByRole("button", { name: /^Merged archive \(1\) View$/ });
        const archive = view.element();
        const scrollport = archive.closest<HTMLElement>(boardScrollportSelector);
        if (!scrollport) throw new Error("Missing Done scrollport");
        const edge = innerHeight - phoneInset;
        expect(scrollport.scrollTop).toBe(0);
        expect(scrollport.scrollHeight).toBe(scrollport.clientHeight);
        expect(scrollport.getBoundingClientRect().bottom).toBeCloseTo(edge, 0);
        expect(archive.getBoundingClientRect().bottom).toBeCloseTo(edge - 10, 0);

        await act(async () => view.click());
        expect(page.getByRole("button", { name: /^Item shipped/ }).element().textContent).toContain(
          "Item shipped",
        );
      } finally {
        await unmount();
        container.remove();
        restore();
      }
    },
  );

  it("renders Idle badge (always visible, accessible, no native title) and enabled empty-state copy on an empty enabled board, and toggles Pause -> Resume", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const badge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(badge).not.toBeNull();
      expect(badge?.textContent?.trim()).toBe("Idle");
      expect(badge?.getAttribute("role")).toBe("status");
      expect(badge?.getAttribute("aria-label")).toBe(
        "Board is enabled and idle — no active agents",
      );
      expect(badge?.hasAttribute("title")).toBe(false);
      // Must remain visible on mobile (<640px) — never CSS display:none.
      expect(badge?.className).not.toContain("hidden");
      expect(badge?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");

      expect(container.textContent).toContain(
        "Queued items start automatically while the board is enabled.",
      );
      expect(container.textContent).not.toContain("when the board is running");

      const pauseButtons = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Pause Vibe board"]'),
      ];
      expect(pauseButtons.length).toBeGreaterThanOrEqual(1);
      expect(pauseButtons[0]?.textContent?.trim()).toBe("Pause");

      await act(async () => {
        pauseButtons[0]?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, status: "paused" },
      });

      // Switch to paused state and verify Resume verb + paused empty-state copy.
      fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "paused", items: [] }));
      await render();

      const pausedBadge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(pausedBadge?.textContent?.trim()).toBe("Paused");
      expect(pausedBadge?.getAttribute("aria-label")).toBe(
        "Board is paused — queued items will not start automatically",
      );
      expect(container.textContent).toContain(
        "Board is paused. Resume the board to start queued items automatically.",
      );

      const resumeButtons = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Resume Vibe board"]'),
      ];
      expect(resumeButtons.length).toBeGreaterThanOrEqual(1);
      expect(resumeButtons[0]?.textContent?.trim()).toBe("Resume");

      await act(async () => {
        resumeButtons[0]?.click();
      });
      expect(fixture.updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, status: "running" },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("saves the board's fast mode and badges the items that run fast", async () => {
    const inherits = makeItem("inherits", "queued");
    const explicit = { ...makeItem("explicit", "queued"), fastMode: true };
    const standard = { ...makeItem("standard", "queued"), fastMode: false };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [inherits, explicit, standard] }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const badgeLabels = () =>
      Array.from(container.querySelectorAll('[data-slot="vibe-fast-mode-badge"]')).map(
        (badge) => badge.querySelector(".sr-only")?.textContent,
      );
    try {
      await render();
      expect(badgeLabels()).toEqual(["Fast mode for this item"]);

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });
      const setting = container.querySelector('[data-slot="vibe-board-fast-mode-setting"]');
      const options = Array.from(setting?.querySelectorAll('[role="radio"]') ?? []);
      expect(options.map((option) => option.textContent)).toEqual(["Standard", "Fast"]);
      expect(options[0]?.getAttribute("aria-checked")).toBe("true");

      await act(async () => {
        (options[1] as HTMLButtonElement | undefined)?.click();
      });
      expect(fixture.updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, fastMode: true },
      });

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          fastMode: true,
          items: [inherits, explicit, standard],
          updatedAt: "2026-12-10T10:05:00.000Z",
        }),
      );
      await render();
      expect(options[1]?.getAttribute("aria-checked")).toBe("true");
      expect(badgeLabels().toSorted()).toEqual([
        "Fast mode for this item",
        "Fast mode, from the board default",
      ]);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("marks tickets that go first, once each, and not when they are finished", async () => {
    const schedule = {
      kind: "once",
      timezone: "UTC",
      runAt: "2026-12-11T09:00:00.000Z",
      enabled: true,
      priority: true,
    } as const;
    const goesFirst = { priorityResourceAllocation: true };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [
          { ...makeItem("own", "queued"), ...goesFirst },
          { ...makeItem("working", "working"), ...goesFirst },
          { ...makeItem("both", "queued"), ...goesFirst, schedule, nextRunAt: schedule.runAt },
          { ...makeItem("scheduled", "queued"), schedule, nextRunAt: schedule.runAt },
          { ...makeItem("early", "working"), schedule },
          { ...makeItem("ordinary", "queued"), priority: "blocker" },
          { ...makeItem("finished", "done"), ...goesFirst },
        ],
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    // The ticket a chip belongs to: the closest element around it that also has a title.
    const ticketOf = (chip: Element) => {
      for (let node: Element | null = chip; node; node = node.parentElement) {
        const title = /Item (own|early|working|both|scheduled|ordinary|finished)/.exec(
          node.textContent ?? "",
        );
        if (title) return title[1];
      }
      return undefined;
    };
    const chips = (slot: string) =>
      Array.from(container.querySelectorAll(`[data-slot="${slot}"]`))
        .map(ticketOf)
        .toSorted();
    try {
      await render();
      expect(chips("vibe-priority-allocation-badge")).toEqual(["early", "own", "working"]);
      expect(chips("vibe-schedule-priority-badge")).toEqual(["both", "scheduled"]);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("creates a ticket with priority resource allocation from the Manual form", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ usesWorktrees: true }));
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === label,
      );
      expect(button, label).toBeTruthy();
      await act(async () => button!.click());
    };
    const addTicket = async (title: string) => {
      const input = document.querySelector<HTMLInputElement>("#vibe-new-title")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          title,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Add to queue");
    };
    const control = () =>
      document.querySelector<HTMLElement>(
        '[data-slot="vibe-priority-allocation-field"] [role="switch"]',
      )!;
    const created = () =>
      fixture.createItem.mock.calls.map(
        ([args]) =>
          (args as { readonly input: { readonly priorityResourceAllocation?: boolean } }).input
            .priorityResourceAllocation,
      );
    try {
      await render();
      await click("New item");
      await click("Manual");
      expect(control().getAttribute("aria-checked")).toBe("false");
      await act(async () => control().click());
      await addTicket("Fix the release build");
      expect(created()).toEqual([true]);
      if (!document.querySelector("#vibe-new-title")) {
        await click("New item");
        await click("Manual");
      }
      // The next ticket starts as an ordinary one.
      expect(control().getAttribute("aria-checked")).toBe("false");
      await addTicket("Tidy the notes");
      expect(created()).toEqual([true, undefined]);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("shows compact Skip review badges on non-done cards and creates skipReview tickets from Manual", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        usesWorktrees: true,
        repositoryRoot: "/tmp/acme-app",
        items: [
          { ...makeItem("queued-skip", "queued"), skipReview: true },
          {
            ...makeItem("staged-skip", "ready-to-release"),
            skipReview: true,
            repositoryRoot: "/tmp/acme-app",
          },
          { ...makeItem("ordinary", "queued") },
          { ...makeItem("done-skip", "done"), skipReview: true },
        ],
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const ticketOf = (chip: Element) => {
      for (let node: Element | null = chip; node; node = node.parentElement) {
        const match = /Item (queued-skip|staged-skip|ordinary|done-skip)/.exec(
          node.textContent ?? "",
        );
        if (match) return match[1];
      }
      return undefined;
    };
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === label,
      );
      expect(button, label).toBeTruthy();
      await act(async () => button!.click());
    };
    const addTicket = async (title: string) => {
      const input = document.querySelector<HTMLInputElement>("#vibe-new-title")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          title,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Add to queue");
    };
    const control = () =>
      document.querySelector<HTMLElement>('[data-slot="vibe-skip-review-field"] [role="switch"]')!;
    const createdSkip = () =>
      fixture.createItem.mock.calls.map(
        ([args]) =>
          (args as { readonly input: { readonly skipReview?: boolean } }).input.skipReview,
      );
    try {
      await render();
      expect(container.textContent).toContain("Review skipped and ready to merge.");
      expect(container.textContent).not.toContain("Passed review and ready to merge.");
      const skipBadges = Array.from(
        container.querySelectorAll('[data-slot="vibe-skip-review-badge"]'),
      )
        .map(ticketOf)
        .toSorted();
      expect(skipBadges).toEqual(["queued-skip", "staged-skip"]);

      fixture.createItem.mockClear();
      await click("New item");
      await click("Manual");
      expect(control().getAttribute("aria-checked")).toBe("false");
      await act(async () => control().click());
      await addTicket("Ship straight to staged");
      expect(createdSkip()).toEqual([true]);

      if (!document.querySelector("#vibe-new-title")) {
        await click("New item");
        await click("Manual");
      }
      expect(control().getAttribute("aria-checked")).toBe("false");
      await addTicket("Regular reviewed ticket");
      expect(createdSkip()).toEqual([true, undefined]);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("shows what a waiting item needs, each parked worktree's size, and the project's worktree settings", async () => {
    const waiting = {
      ...makeItem("waiting", "queued"),
      spaceWait: {
        message: "The full explanation, shown in the item's details.",
        neededBytes: 14 * 1024 ** 3,
        freeBytes: 9 * 1024 ** 3,
      },
    } as VibeItem;
    const kept = { ...makeItem("kept", "queued"), worktreeBytes: 3 * 1024 ** 3 } as VibeItem;
    const unmeasured = makeItem("unmeasured", "queued");
    const snapshot = makeSnapshot({ items: [waiting, kept, unmeasured] });
    fixture.boardResult = AsyncResult.success(snapshot);
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const settings = () => container.querySelector('[data-slot="vibe-board-worktree-settings"]');
    try {
      await render();
      const wait = container.querySelector('[data-testid="vibe-item-space-wait-waiting"]');
      expect(wait?.textContent).toBe("Waiting for disk space: needs 14.0 GB, 9.00 GB free");
      expect(container.querySelectorAll('[data-testid^="vibe-item-space-wait-"]')).toHaveLength(1);
      const sizes = Array.from(container.querySelectorAll('[data-slot="vibe-worktree-size"]'));
      expect(new Set(sizes.map((size) => size.textContent))).toEqual(
        new Set([
          "Removing the worktree frees up to 3 GB. Files shared with other copies stay in use, so it can be less.",
        ]),
      );

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });
      // A server without the setting does not send it.
      expect(settings()).toBeNull();
      fixture.boardResult = AsyncResult.success({
        ...snapshot,
        usesWorktrees: true,
        board: { ...snapshot.board, worktreesDir: null, worktreeReserveBytes: null },
      });
      await render();
      expect(settings()).not.toBeNull();
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("marks an item whose review comes next, while it is queued and while it starts", async () => {
    const queued = { ...makeItem("queued-review", "queued"), reviewNext: true } as VibeItem;
    const starting = {
      ...makeItem("starting-review", "working"),
      reviewNext: true,
      mergePriority: true,
    } as VibeItem;
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [queued, starting, makeItem("fresh", "queued")] }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const label = (id: string) =>
        container.querySelector(`[data-testid="vibe-item-review-next-${id}"]`)?.textContent;
      expect(label("queued-review")).toBe("Review next");
      // The blocker tag does not hide it.
      expect(label("starting-review")).toBe("Review next");
      expect(label("fresh")).toBeUndefined();
    } finally {
      await unmount();
      container.remove();
    }
  });

  const freshChatTradeoff =
    "New threads may reduce mistakes and prompt bias carried over from earlier rounds. They get fewer prompt cache hits and use more tokens.";

  function expectNoteInSettings(note: Element, settings: HTMLElement) {
    const bounds = note.getBoundingClientRect();
    const top = settings.getBoundingClientRect().top + settings.clientTop;
    expect(bounds.top).toBeGreaterThanOrEqual(top - 1);
    expect(bounds.bottom).toBeLessThanOrEqual(top + settings.clientHeight + 1);
  }

  function getSettingsScrollport() {
    const panel = document.getElementById("vibe-board-model-settings");
    if (!panel) throw new Error("Missing board settings scrollport");
    return panel;
  }

  it("shows the inline tradeoff only when Fresh per round is selected", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ reuseChats: true }));
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });

      const chatMode = container.querySelector('[aria-label="Ticket chat reuse mode"]');
      const freshOption = Array.from(chatMode?.querySelectorAll('[role="radio"]') ?? []).find(
        (option) => option.textContent === "Fresh per round",
      );
      expect(freshOption?.getAttribute("aria-checked")).toBe("false");
      expect(container.querySelector('[role="note"]')).toBeNull();

      fixture.boardResult = AsyncResult.success(makeSnapshot({ reuseChats: false }));
      await render();

      expect(freshOption?.getAttribute("aria-checked")).toBe("true");
      expect(container.querySelector('[role="note"]')?.textContent).toBe(freshChatTradeoff);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "keeps each chat mode selected until the subscription catches up and supports keyboard tooltips",
    async () => {
      const original = makeSnapshot({ reuseChats: true });
      const savedFresh = makeSnapshot({ reuseChats: false, updatedAt: "2026-12-10T10:01:00.000Z" });
      const savedReuse = makeSnapshot({ reuseChats: true, updatedAt: "2026-12-10T10:02:00.000Z" });
      fixture.boardResult = AsyncResult.success(original);
      const { page, userEvent } = await import("vite-plus/test/browser");
      let finishFirstUpdate!: () => void;
      const firstUpdate = new Promise<{ _tag: "Success"; value: VibeBoardSnapshot }>((resolve) => {
        finishFirstUpdate = () => resolve({ _tag: "Success", value: savedFresh });
      });
      fixture.updateBoard
        .mockImplementationOnce(() => firstUpdate)
        .mockResolvedValueOnce({ _tag: "Success", value: savedReuse })
        .mockResolvedValueOnce({ _tag: "Failure" });
      await page.viewport(1024, 640);
      await import("../../index.css");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        await render();
        await act(async () => page.getByTestId("vibe-board-models-toggle").click());

        const group = page.getByRole("radiogroup", { name: "Ticket chat reuse mode" });
        const reuse = group.getByRole("radio", { name: "Reuse chats" });
        const fresh = group.getByRole("radio", { name: "Fresh per round" });
        const tooltip = page.getByRole("tooltip", { name: freshChatTradeoff });
        await expect.element(fresh).toHaveAccessibleDescription(freshChatTradeoff);
        await expect.element(fresh).not.toBeChecked();
        await expect.element(tooltip).not.toBeInTheDocument();

        const panel = getSettingsScrollport();
        expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
        const panelBottom =
          panel.getBoundingClientRect().top + panel.clientTop + panel.clientHeight;
        panel.scrollTop += Math.ceil(reuse.element().getBoundingClientRect().bottom - panelBottom);
        await act(async () => reuse.element().focus({ preventScroll: true }));
        await act(async () => userEvent.keyboard("{ArrowRight}"));
        await expect.element(fresh).toHaveFocus();
        expect(fixture.updateBoard).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, reuseChats: false },
        });
        await expect.element(fresh).toBeChecked();
        await expect.element(tooltip).toBeVisible();
        await expect.element(tooltip).toHaveTextContent(freshChatTradeoff);
        await expect.element(fresh).toHaveAttribute("aria-describedby", tooltip.element().id);

        const note = page.getByRole("note");
        await expect.element(note).toHaveTextContent(freshChatTradeoff);
        expectNoteInSettings(note.element(), panel);

        await act(async () => finishFirstUpdate());
        fixture.boardResult = AsyncResult.success({ ...original });
        await render();
        await expect.element(fresh).toBeChecked();
        await expect.element(note).toBeVisible();

        fixture.boardResult = AsyncResult.success(savedFresh);
        await render();
        await expect.element(fresh).toBeChecked();
        await expect.element(note).toBeVisible();

        await act(async () => userEvent.keyboard("{Escape}"));
        await expect.element(tooltip).not.toBeInTheDocument();
        await expect.element(fresh).toHaveFocus();
        await expect.element(fresh).toHaveAccessibleDescription(freshChatTradeoff);

        await act(async () => userEvent.keyboard("{ArrowLeft}"));
        await expect.element(reuse).toHaveFocus();
        await expect.element(reuse).toBeChecked();
        expect(fixture.updateBoard).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, reuseChats: true },
        });
        fixture.boardResult = AsyncResult.success({ ...savedFresh });
        await render();
        await expect.element(reuse).toBeChecked();
        await expect.element(note).not.toBeInTheDocument();

        fixture.boardResult = AsyncResult.success(savedReuse);
        await render();
        await expect.element(reuse).toBeChecked();
        await expect.element(note).not.toBeInTheDocument();

        await act(async () => userEvent.keyboard("{ArrowRight}"));
        await expect.element(reuse).toBeChecked();
        await expect.element(note).not.toBeInTheDocument();
      } finally {
        await act(async () => finishFirstUpdate());
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)("shows the tradeoff inline at 320px without an overlay", async () => {
    const { page } = await import("vite-plus/test/browser");
    const savedFresh = makeSnapshot({ reuseChats: false, updatedAt: "2026-12-10T10:01:00.000Z" });
    fixture.boardResult = AsyncResult.success(makeSnapshot({ reuseChats: true }));
    fixture.updateBoard.mockResolvedValueOnce({ _tag: "Success", value: savedFresh });
    await page.viewport(320, 568);
    await import("../../index.css");
    const container = document.createElement("div");
    container.style.height = "100dvh";
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      await act(async () => page.getByTestId("vibe-board-mobile-menu-toggle").click());
      await act(async () =>
        page.getByRole("button", { name: "Models and board settings" }).click(),
      );
      const group = page.getByRole("radiogroup", { name: "Ticket chat reuse mode" });
      const reuse = group.getByRole("radio", { name: "Reuse chats" });
      const fresh = group.getByRole("radio", { name: "Fresh per round" });
      const help = page.getByRole("paragraph").filter({ hasText: freshChatTradeoff });
      const tooltip = page.getByRole("tooltip", { name: freshChatTradeoff });
      await expect.element(help).toBeVisible();
      for (const radio of [reuse, fresh]) {
        const { height, width } = radio.element().getBoundingClientRect();
        expect(height).toBeGreaterThanOrEqual(20);
        expect(height).toBeLessThan(40);
        expect(width).toBeGreaterThan(0);
      }
      await expect.element(fresh).toHaveAccessibleDescription(freshChatTradeoff);
      const panel = getSettingsScrollport();
      panel.scrollTop = panel.scrollHeight;
      await act(async () => fresh.click());
      await expect.element(fresh).toHaveFocus();
      await expect.element(fresh).toBeChecked();
      const note = page.getByRole("note");
      await expect.element(note).toHaveTextContent(freshChatTradeoff);
      expectNoteInSettings(note.element(), panel);
      await expect.element(tooltip).not.toBeInTheDocument();
      await expect.element(fresh).toHaveAccessibleDescription(freshChatTradeoff);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("updates the Working column badge when only waits change and clears the last wait", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      for (const [statuses, label, description] of [
        [["waiting-resource"], "Waiting", "1 item waiting for host resources"],
        [["waiting-merge"], "Waiting", "1 item waiting for another item, a chat or a time"],
        [
          ["waiting-resource", "waiting-merge"],
          "Waiting",
          "1 item waiting for host resources · 1 item waiting for another item, a chat or a time",
        ],
        [
          ["working", "waiting-resource"],
          "Running",
          "1 active agent running · 1 item waiting for host resources",
        ],
        [
          ["working", "waiting-merge"],
          "Running",
          "1 active agent running · 1 item waiting for another item, a chat or a time",
        ],
        [["working"], "Running", "1 active agent running"],
        [["waiting-resource"], "Waiting", "1 item waiting for host resources"],
        [["queued"], "Idle", "Board is enabled and idle — no active agents"],
      ] as const) {
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            status: "running",
            items: statuses.map((status, i) => makeItem("item-" + i, status)),
          }),
        );
        await render();
        const badge = container.querySelector('[data-testid="vibe-board-status-badge"]');
        expect(badge?.textContent?.trim()).toBe(label);
        expect(badge?.getAttribute("aria-label")).toBe(description);
        expect(badge?.getAttribute("tabindex")).toBe("0");
        expect(badge?.hasAttribute("title")).toBe(false);
      }
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("renders Running when an item is working/merging and Pausing when paused while an agent is finishing", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ status: "running", items: [makeItem("item-1", "merging")] }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const runningBadge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(runningBadge?.textContent?.trim()).toBe("Running");
      expect(runningBadge?.getAttribute("aria-label")).toBe("1 active agent running");

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ status: "paused", items: [makeItem("item-1", "working")] }),
      );
      await render();

      const drainingBadge = container.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(drainingBadge?.textContent?.trim()).toBe("Pausing");
      expect(drainingBadge?.getAttribute("data-draining")).toBe("true");
      expect(drainingBadge?.getAttribute("aria-label")).toBe(
        "Board is paused — 1 active agent finishing",
      );
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("omits retired Auto-tag migration controls across board, mobile drawer, and remount/refresh even when untagged and legacy items exist", async () => {
    const legacyItem: VibeItem = {
      ...makeItem("item-legacy", "queued"),
      tags: ["collision"],
    };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        status: "running",
        items: [makeItem("item-untagged", "queued"), legacyItem],
      }),
    );

    const mountAndAssertNoAutoTag = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        await render();
        expect(container.querySelector('button[aria-label="Auto-tag untagged items"]')).toBeNull();
        expect(
          container.querySelector('button[aria-label="Auto-tag is already running"]'),
        ).toBeNull();
        expect(container.textContent).not.toContain("Auto-tag");
        // Both untagged and legacy-tagged items remain visible and selectable.
        expect(container.textContent).toContain("item-untagged");
        expect(container.textContent).toContain("item-legacy");
      } finally {
        await unmount();
        container.remove();
      }
    };

    await mountAndAssertNoAutoTag();
    // Simulate a page refresh/remount and confirm the migration control stays gone.
    await mountAndAssertNoAutoTag();
  });

  it("attaches a pasted screenshot once in both Auto and Manual tabs when clipboardData exposes files and items", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const openNewRequestDialog = async () => {
        const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.includes("New item"),
        );
        expect(addButton).toBeDefined();
        await act(async () => {
          addButton?.click();
        });
      };

      const dispatchClipboardPaste = (
        target: Element,
        clipboardData: {
          readonly files: ReadonlyArray<File>;
          readonly items: ReadonlyArray<{
            readonly kind: string;
            readonly type: string;
            readonly getAsFile: () => File | null;
          }>;
        },
        options?: { readonly defaultPrevented?: boolean },
      ) => {
        const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
        if (options?.defaultPrevented) {
          pasteEvent.preventDefault();
        }
        Object.defineProperty(pasteEvent, "clipboardData", {
          value: clipboardData,
        });
        target.dispatchEvent(pasteEvent);
        return pasteEvent;
      };

      await openNewRequestDialog();

      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextarea).not.toBeNull();

      // Plain text paste does not preventDefault or attach anything.
      let textPaste!: Event;
      await act(async () => {
        textPaste = dispatchClipboardPaste(autoTextarea!, {
          files: [],
          items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        });
      });
      expect(textPaste.defaultPrevented).toBe(false);
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(0);

      // Single screenshot exposed via both files and items with different lastModified attaches once
      // and stops propagation so outer paste listeners do not also see it.
      const outerPasteSpy = vi.fn();
      document.body.addEventListener("paste", outerPasteSpy);
      try {
        const shotFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
          type: "image/png",
          lastModified: 1_700_000_000_000,
        });
        const shotFromItems = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
          type: "image/png",
          lastModified: 1_700_000_000_015,
        });
        let singleImagePaste!: Event;
        await act(async () => {
          singleImagePaste = dispatchClipboardPaste(autoTextarea!, {
            files: [shotFromFiles],
            items: [{ kind: "file", type: "image/png", getAsFile: () => shotFromItems }],
          });
        });
        expect(singleImagePaste.defaultPrevented).toBe(true);
        expect(outerPasteSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);
        });
      } finally {
        document.body.removeEventListener("paste", outerPasteSpy);
      }

      // Already-defaultPrevented paste event is ignored.
      const ignoredShot = new File([new Uint8Array([7, 7, 7])], "ignored.png", {
        type: "image/png",
      });
      await act(async () => {
        dispatchClipboardPaste(
          autoTextarea!,
          {
            files: [ignoredShot],
            items: [{ kind: "file", type: "image/png", getAsFile: () => ignoredShot }],
          },
          { defaultPrevented: true },
        );
      });
      expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);

      // Switch to Manual tab and paste two distinct images where items carry distinct lastModified timestamps.
      const manualTab = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.trim() === "Manual");
      expect(manualTab).toBeDefined();
      await act(async () => {
        manualTab?.click();
      });

      const manualTitleInput = document.querySelector<HTMLInputElement>("#vibe-new-title");
      expect(manualTitleInput).not.toBeNull();

      const secondShotFiles = new File([new Uint8Array([5, 6, 7])], "second.png", {
        type: "image/png",
        lastModified: 1_700_000_001_000,
      });
      const secondShotItems = new File([new Uint8Array([5, 6, 7])], "second.png", {
        type: "image/png",
        lastModified: 1_700_000_001_011,
      });
      const thirdShotFiles = new File([new Uint8Array([8, 9, 10])], "third.png", {
        type: "image/png",
        lastModified: 1_700_000_002_000,
      });
      const thirdShotItems = new File([new Uint8Array([8, 9, 10])], "third.png", {
        type: "image/png",
        lastModified: 1_700_000_002_019,
      });
      let multiPaste!: Event;
      await act(async () => {
        multiPaste = dispatchClipboardPaste(manualTitleInput!, {
          files: [secondShotFiles, thirdShotFiles],
          items: [
            { kind: "file", type: "image/png", getAsFile: () => secondShotItems },
            { kind: "file", type: "image/png", getAsFile: () => thirdShotItems },
          ],
        });
      });
      expect(multiPaste.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(3);
      });

      // Pasting the same screenshot again in a separate Cmd+V and removing one removes only that copy.
      const duplicateCopy = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_003_000,
      });
      await act(async () => {
        dispatchClipboardPaste(manualTitleInput!, {
          files: [duplicateCopy],
          items: [],
        });
      });
      await vi.waitFor(() => {
        expect(
          document.querySelectorAll('button[aria-label="Remove screenshot.png"]'),
        ).toHaveLength(2);
      });
      const removeScreenshotButtons = document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Remove screenshot.png"]',
      );
      await act(async () => {
        removeScreenshotButtons[0]?.click();
      });
      await vi.waitFor(() => {
        expect(
          document.querySelectorAll('button[aria-label="Remove screenshot.png"]'),
        ).toHaveLength(1);
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  function configureIntakeProvider() {
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [astraModel],
      slashCommands: [],
      skills: [],
    };
    fixture.configs.set(ENV_ID, { providers: [provider], environment: { label: "Studio Mac" } });
    return { instanceId: provider.instanceId, model: astraModel.slug };
  }

  it("handles non-image drops, concurrent cap overflow, FileReader errors, and creating/submit cancellation in the New Vibe dialog", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [], builder: configureIntakeProvider() }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("New item"),
      );
      await act(async () => {
        addButton?.click();
      });

      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextarea).not.toBeNull();

      // Dropping a non-image file calls preventDefault + stopPropagation and surfaces an error.
      const outerDropSpy = vi.fn();
      document.body.addEventListener("drop", outerDropSpy);
      try {
        const textDrop = new Event("drop", { bubbles: true, cancelable: true });
        const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });
        Object.defineProperty(textDrop, "dataTransfer", {
          value: { files: [txtFile], items: [] },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(textDrop);
        });
        expect(textDrop.defaultPrevented).toBe(true);
        expect(outerDropSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(document.body.textContent).toContain(
            "Only image attachments are supported right now.",
          );
        });
      } finally {
        document.body.removeEventListener("drop", outerDropSpy);
      }

      // Concurrent pastes racing near VIBE_MAX_ITEM_ATTACHMENTS clamp to the cap and keep the limit error visible.
      const makeBatch = (prefix: string, count: number) =>
        Array.from(
          { length: count },
          (_, index) =>
            new File([new Uint8Array([index + 1, 2, 3])], `${prefix}-${index}.png`, {
              type: "image/png",
            }),
        );
      const batchA = makeBatch("a", VIBE_MAX_ITEM_ATTACHMENTS - 1);
      const batchB = makeBatch("b", 3);
      await act(async () => {
        const pasteA = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteA, "clipboardData", { value: { files: batchA, items: [] } });
        const pasteB = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteB, "clipboardData", { value: { files: batchB, items: [] } });
        autoTextarea!.dispatchEvent(pasteA);
        autoTextarea!.dispatchEvent(pasteB);
      });
      await vi.waitFor(() => {
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(
          VIBE_MAX_ITEM_ATTACHMENTS,
        );
        expect(document.body.textContent).toContain(
          `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`,
        );
      });

      // Remove all attachments, then verify FileReader errors are caught and shown cleanly.
      while (document.querySelector('button[aria-label^="Remove "]')) {
        await act(async () => {
          document.querySelector<HTMLButtonElement>('button[aria-label^="Remove "]')?.click();
        });
      }

      const originalFileReader = globalThis.FileReader;
      class FailingFileReader {
        error = new DOMException("Disk read failed", "NotReadableError");
        result: string | null = null;
        private listeners = new Map<string, Array<() => void>>();
        addEventListener(type: string, listener: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(listener);
          this.listeners.set(type, list);
        }
        readAsDataURL() {
          queueMicrotask(() => {
            for (const listener of this.listeners.get("error") ?? []) listener();
          });
        }
      }
      vi.stubGlobal("FileReader", FailingFileReader);
      try {
        const badPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(badPaste, "clipboardData", {
          value: {
            files: [new File([new Uint8Array([1, 2])], "broken.png", { type: "image/png" })],
            items: [],
          },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(badPaste);
        });
        await vi.waitFor(() => {
          expect(document.body.textContent).toContain("Disk read failed");
        });
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
      }

      // While submitting (creating === true), paste is ignored and an in-flight read does not leak after reset.
      let resolveSubmit:
        | ((value: {
            readonly _tag: "Success";
            readonly value: { readonly threadId: ThreadId };
          }) => void)
        | null = null;
      fixture.autoIntake.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSubmit = resolve;
          }),
      );

      let finishDeferredRead: (() => void) | null = null;
      class DeferredFileReader {
        error = null;
        result = "data:image/png;base64,AQID";
        private listeners = new Map<string, Array<() => void>>();
        addEventListener(type: string, listener: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(listener);
          this.listeners.set(type, list);
        }
        readAsDataURL() {
          finishDeferredRead = () => {
            for (const listener of this.listeners.get("load") ?? []) listener();
          };
        }
      }

      // Attach one valid image first so Auto submit button is enabled.
      const readyPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(readyPaste, "clipboardData", {
        value: {
          files: [new File([new Uint8Array([1, 2, 3])], "ready.png", { type: "image/png" })],
          items: [],
        },
      });
      await act(async () => {
        autoTextarea!.dispatchEvent(readyPaste);
      });
      await vi.waitFor(() => {
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);
      });

      // Start an in-flight FileReader, then immediately click submit.
      vi.stubGlobal("FileReader", DeferredFileReader);
      try {
        const inflightPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(inflightPaste, "clipboardData", {
          value: {
            files: [new File([new Uint8Array([4, 5, 6])], "inflight.png", { type: "image/png" })],
            items: [],
          },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(inflightPaste);
        });
        expect(finishDeferredRead).not.toBeNull();

        const submitButton = Array.from(
          document.querySelectorAll<HTMLButtonElement>("button"),
        ).find((button) => button.textContent?.includes("Auto-route"));
        expect(submitButton).toBeDefined();
        await act(async () => {
          submitButton?.click();
        });

        // While creating, Add images button and file input are disabled and new pastes are ignored.
        const addImagesButton = Array.from(
          document.querySelectorAll<HTMLButtonElement>("button"),
        ).find((button) => button.textContent?.includes("Add images"));
        expect(addImagesButton?.disabled).toBe(true);
        const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
        expect(fileInput?.disabled).toBe(true);
        const blockedPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(blockedPaste, "clipboardData", {
          value: {
            files: [
              new File([new Uint8Array([9, 9, 9])], "during-submit.png", { type: "image/png" }),
            ],
            items: [],
          },
        });
        await act(async () => {
          autoTextarea!.dispatchEvent(blockedPaste);
        });
        expect(blockedPaste.defaultPrevented).toBe(true);

        // Complete the submit and then resolve the stale in-flight FileReader.
        await act(async () => {
          resolveSubmit?.({
            _tag: "Success",
            value: { threadId: "thread-intake-1" as ThreadId },
          });
        });
        await act(async () => {
          finishDeferredRead?.();
        });

        // Reopen the dialog and confirm no stale attachment leaked into the fresh draft.
        await act(async () => {
          addButton?.click();
        });
        expect(document.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(0);
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
      }
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("focuses primary inputs on desktop while avoiding auto-focus on coarse pointers, and sizes textareas with keyboard-open bounds", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("New item"),
      );
      expect(addButton).toBeDefined();

      await act(async () => {
        addButton?.click();
      });

      const dialogPopup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(dialogPopup?.classList.contains("max-sm:pb-(--dialog-bottom-safe-area)")).toBe(true);
      expect(autoTextarea).not.toBeNull();

      // Desktop/fine-pointer opens focus the primary text input comfortably.
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(autoTextarea);
      });

      // Description and label avoid desktop-only ⌘V copy.
      const description = document.querySelector<HTMLElement>('[data-slot="dialog-description"]');
      expect(description?.textContent).not.toContain("⌘V");

      // Immediate Escape from the textarea dismisses the dialog cleanly.
      await act(async () => {
        autoTextarea?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
      });

      // On coarse-pointer/touch devices, opening the dialog focuses the popup container so the soft keyboard does not jump open.
      const originalMatchMedia = window.matchMedia.bind(window);
      const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(pointer: coarse)"
          ? {
              ...originalMatchMedia(query),
              matches: true,
              media: query,
            }
          : originalMatchMedia(query),
      );
      try {
        await act(async () => {
          addButton?.click();
        });
        const coarsePopup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
        const coarseAutoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
        expect(coarsePopup).not.toBeNull();
        expect(coarseAutoTextarea).not.toBeNull();
        await vi.waitFor(() => {
          expect(document.activeElement).toBe(coarsePopup);
        });
        expect(document.activeElement).not.toBe(coarseAutoTextarea);
        await act(async () => {
          coarsePopup?.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
          );
        });
        await vi.waitFor(() => {
          expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
        });
      } finally {
        matchMediaSpy.mockRestore();
      }

      // Reopening on desktop focuses the Auto textarea again.
      await act(async () => {
        addButton?.click();
      });
      const reopenedPopup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
      const reopenedAutoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(reopenedPopup).not.toBeNull();
      expect(reopenedAutoTextarea).not.toBeNull();
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(reopenedAutoTextarea);
      });

      // Request textarea has responsive min-height, keyboard-open height caps, overscroll-contain, fine-pointer resize, and no inline minHeight.
      expect(reopenedAutoTextarea?.hasAttribute("autofocus")).toBe(false);
      expect(reopenedAutoTextarea?.getAttribute("enterkeyhint")).toBe("enter");
      expect(reopenedAutoTextarea?.className).toContain("min-w-0");
      expect(reopenedAutoTextarea?.className).toContain("min-h-28");
      expect(reopenedAutoTextarea?.className).toContain("max-sm:min-h-24");
      expect(reopenedAutoTextarea?.className).toContain("max-h-72");
      expect(reopenedAutoTextarea?.className).toContain(
        "max-md:[[data-keyboard-open=true]_&]:min-h-20",
      );
      expect(reopenedAutoTextarea?.className).toContain(
        "max-md:[[data-keyboard-open=true]_&]:max-h-36",
      );
      expect(reopenedAutoTextarea?.className).toContain("overflow-y-auto");
      expect(reopenedAutoTextarea?.className).toContain("overscroll-contain");
      expect(reopenedAutoTextarea?.className).toContain("resize-none");
      expect(reopenedAutoTextarea?.className).toContain("sm:pointer-fine:resize-y");
      expect(reopenedAutoTextarea?.style.minHeight).toBe("");

      // Auto/Manual tablist supports roving tabIndex, aria-controls/tabpanel, and ArrowRight/ArrowLeft switching
      // without ever auto-focusing text inputs.
      const autoTab = document.querySelector<HTMLButtonElement>("#vibe-create-tab-auto");
      const manualTab = document.querySelector<HTMLButtonElement>("#vibe-create-tab-manual");
      expect(autoTab?.getAttribute("aria-controls")).toBe("vibe-create-tabpanel-auto");
      expect(autoTab?.tabIndex).toBe(0);
      expect(manualTab?.tabIndex).toBe(-1);
      expect(document.querySelector('[role="tabpanel"]#vibe-create-tabpanel-auto')).not.toBeNull();

      await act(async () => {
        autoTab?.focus();
        autoTab?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
      });

      const titleInput = document.querySelector<HTMLInputElement>("#vibe-new-title");
      const descriptionTextarea =
        document.querySelector<HTMLTextAreaElement>("#vibe-new-description");
      expect(titleInput).not.toBeNull();
      expect(descriptionTextarea).not.toBeNull();
      expect(document.activeElement).toBe(manualTab);
      expect(manualTab?.getAttribute("aria-selected")).toBe("true");
      expect(manualTab?.tabIndex).toBe(0);
      expect(autoTab?.tabIndex).toBe(-1);
      expect(
        document.querySelector('[role="tabpanel"]#vibe-create-tabpanel-manual'),
      ).not.toBeNull();
      expect(titleInput?.hasAttribute("autofocus")).toBe(false);
      const addTagTrigger = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Add tag"]',
      );
      expect(addTagTrigger).not.toBeNull();
      expect(addTagTrigger?.classList.contains("rounded-full")).toBe(true);
      expect(addTagTrigger?.classList.contains("text-caption/4")).toBe(true);
      expect(addTagTrigger?.classList.contains("text-base")).toBe(false);
      expect(addTagTrigger?.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      expect(document.querySelector('input[aria-label="Add tag"]')).toBeNull();

      await act(async () => {
        addTagTrigger!.click();
      });
      const tagInput = document.querySelector<HTMLInputElement>('input[aria-label="Add tag"]');
      expect(tagInput).not.toBeNull();
      expect(document.activeElement).toBe(tagInput);
      expect(tagInput?.classList.contains("text-base")).toBe(true);
      expect(tagInput?.classList.contains("h-8")).toBe(true);
      expect(tagInput?.classList.contains("h-11")).toBe(false);

      // Escape dismisses only the inline tag editor without closing the Create Item dialog.
      await act(async () => {
        tagInput?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(document.querySelector('[data-slot="dialog-popup"]')).not.toBeNull();
      expect(document.querySelector('input[aria-label="Add tag"]')).toBeNull();

      // Re-opening and committing a tag adds the pill and collapses back to the compact trigger.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')!.click();
      });
      const activeTagInput = document.querySelector<HTMLInputElement>(
        'input[aria-label="Add tag"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          activeTagInput,
          "frontend",
        );
        activeTagInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        activeTagInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
      expect(document.querySelector('button[aria-label="Remove tag frontend"]')).not.toBeNull();
      expect(document.querySelector('input[aria-label="Add tag"]')).toBeNull();

      // Return focus to manualTab so the ArrowLeft keyboard test below runs from manualTab.
      await act(async () => {
        manualTab?.focus();
      });

      // Manual description textarea also preserves responsive min-height, keyboard-open bounds, fine-pointer resize, and scrollable expansion.
      expect(descriptionTextarea?.getAttribute("enterkeyhint")).toBe("enter");
      expect(descriptionTextarea?.className).toContain("min-w-0");
      expect(descriptionTextarea?.className).toContain("min-h-26");
      expect(descriptionTextarea?.className).toContain("max-sm:min-h-22");
      expect(descriptionTextarea?.className).toContain("max-h-72");
      expect(descriptionTextarea?.className).toContain(
        "max-md:[[data-keyboard-open=true]_&]:min-h-18",
      );
      expect(descriptionTextarea?.className).toContain(
        "max-md:[[data-keyboard-open=true]_&]:max-h-32",
      );
      expect(descriptionTextarea?.className).toContain("overflow-y-auto");
      expect(descriptionTextarea?.className).toContain("overscroll-contain");
      expect(descriptionTextarea?.className).toContain("resize-none");
      expect(descriptionTextarea?.className).toContain("sm:pointer-fine:resize-y");
      expect(descriptionTextarea?.style.minHeight).toBe("");

      // ArrowLeft returns to Auto tab with focus on the Auto tab button, not the textarea.
      await act(async () => {
        manualTab?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
        );
      });
      const autoTextareaAfterSwitch =
        document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextareaAfterSwitch).not.toBeNull();
      expect(document.activeElement).toBe(autoTab);

      // Explicit user focus on the textarea still works, and Escape closes the dialog.
      await act(async () => {
        autoTextareaAfterSwitch?.focus();
      });
      expect(document.activeElement).toBe(autoTextareaAfterSwitch);

      await act(async () => {
        autoTextareaAfterSwitch?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("renders inline pasted-attachment feedback inside the composer, supports removal, and handles keyboard ergonomics in both Auto and Manual modes", async () => {
    const instanceId = ProviderInstanceId.make("codex");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [astraModel],
      slashCommands: [],
      skills: [],
    };
    fixture.configs.set(ENV_ID, { providers: [provider], environment: { label: "Studio Mac" } });
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const addButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("New item"),
      );
      expect(addButton).toBeDefined();
      await act(async () => {
        addButton?.click();
      });

      const autoComposer = document.querySelector<HTMLElement>(
        '[data-slot="vibe-request-composer"]',
      );
      const autoTextarea = autoComposer?.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoComposer).not.toBeNull();
      expect(autoTextarea).not.toBeNull();

      // Desktop-only paste hint is gated behind fine-pointer media query.
      const desktopHint = autoComposer?.querySelector<HTMLElement>(
        '[data-slot="vibe-composer-desktop-hint"]',
      );
      expect(desktopHint?.className).toContain("hidden");
      expect(desktopHint?.className).toContain("sm:pointer-fine:inline");

      // Mobile keyboard-open compact toggle for Auto-route model & account exists and toggles expansion cleanly.
      const modelToggle = document.querySelector<HTMLButtonElement>(
        '[data-slot="vibe-auto-model-compact-toggle"]',
      );
      const modelControls = document.querySelector<HTMLElement>("#vibe-auto-model-controls");
      expect(modelToggle).not.toBeNull();
      expect(modelToggle?.getAttribute("aria-expanded")).toBe("false");
      expect(modelToggle?.getAttribute("aria-controls")).toBe("vibe-auto-model-controls");
      expect(modelToggle?.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      expect(modelControls?.className).toContain("max-md:[[data-keyboard-open=true]_&]:hidden");
      await act(async () => {
        modelToggle?.click();
      });
      expect(modelToggle?.getAttribute("aria-expanded")).toBe("true");
      expect(modelControls?.className).not.toContain("max-md:[[data-keyboard-open=true]_&]:hidden");

      // Paste an image directly while typing in Auto mode -> renders inside the composer with live count, visual pill, and role="status".
      const autoImage = new File([new Uint8Array([1, 2, 3, 4])], "bridge-glitch.png", {
        type: "image/png",
      });
      const autoPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(autoPaste, "clipboardData", {
        value: { files: [autoImage], items: [] },
      });
      await act(async () => {
        autoTextarea?.dispatchEvent(autoPaste);
      });

      await vi.waitFor(() => {
        const strip = autoComposer?.querySelector<HTMLElement>(
          '[data-slot="vibe-composer-attachments"]',
        );
        expect(strip).not.toBeNull();
        const chip = strip?.querySelector<HTMLElement>(
          '[data-slot="vibe-composer-attachment-chip"]',
        );
        expect(chip).not.toBeNull();
        expect(chip?.dataset.recent).toBe("true");
        const previewImg = chip?.querySelector<HTMLImageElement>("img");
        expect(previewImg?.alt).toBe("bridge-glitch.png");
        expect(previewImg?.src).toContain("data:image/png");
        expect(chip?.textContent).toContain("bridge-glitch.png");
        const removeBtn = chip?.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove bridge-glitch.png"]',
        );
        expect(removeBtn).not.toBeNull();
        expect(removeBtn?.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      });

      const countPill = autoComposer?.querySelector<HTMLElement>(
        '[data-slot="vibe-composer-attachment-count"]',
      );
      expect(countPill?.textContent).toBe(`1/${VIBE_MAX_ITEM_ATTACHMENTS}`);
      const feedbackPill = autoComposer?.querySelector<HTMLElement>(
        '[data-slot="vibe-composer-attachment-feedback"]',
      );
      expect(feedbackPill?.textContent).toContain("Pasted bridge-glitch.png");
      const statusRegion = autoComposer?.querySelector<HTMLElement>('[role="status"]');
      expect(statusRegion?.textContent).toContain(
        `Pasted bridge-glitch.png (1 of ${VIBE_MAX_ITEM_ATTACHMENTS} attached)`,
      );

      // Removing the pasted attachment clears the chip, clears stale feedback pill, and announces removal.
      const removeAutoBtn = autoComposer?.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove bridge-glitch.png"]',
      );
      await act(async () => {
        removeAutoBtn?.click();
      });
      expect(autoComposer?.querySelector('[data-slot="vibe-composer-attachments"]')).toBeNull();
      expect(
        autoComposer?.querySelector('[data-slot="vibe-composer-attachment-feedback"]'),
      ).toBeNull();
      expect(statusRegion?.textContent).toContain("Removed bridge-glitch.png");

      // Pasting a multi-image batch and removing one immediately updates the feedback pill instead of leaving a stale count.
      const batchOne = new File([new Uint8Array([1, 2, 3])], "batch-a.png", { type: "image/png" });
      const batchTwo = new File([new Uint8Array([4, 5, 6])], "batch-b.png", { type: "image/png" });
      const batchPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(batchPaste, "clipboardData", {
        value: { files: [batchOne, batchTwo], items: [] },
      });
      await act(async () => {
        autoTextarea?.dispatchEvent(batchPaste);
      });
      await vi.waitFor(() => {
        expect(
          autoComposer?.querySelector('[data-slot="vibe-composer-attachment-feedback"]')
            ?.textContent,
        ).toContain("Pasted 2 images");
      });
      await act(async () => {
        autoComposer
          ?.querySelector<HTMLButtonElement>('button[aria-label="Remove batch-a.png"]')
          ?.click();
      });
      expect(
        autoComposer?.querySelector('[data-slot="vibe-composer-attachment-feedback"]')?.textContent,
      ).toContain("Pasted batch-b.png");
      await act(async () => {
        autoComposer
          ?.querySelector<HTMLButtonElement>('button[aria-label="Remove batch-b.png"]')
          ?.click();
      });
      expect(
        autoComposer?.querySelector('[data-slot="vibe-composer-attachment-feedback"]'),
      ).toBeNull();

      // Switch to Manual tab and verify Enter navigation, inline attachment paste/removal, and compact Type/Priority toggle.
      const manualTab = document.querySelector<HTMLButtonElement>("#vibe-create-tab-manual");
      await act(async () => {
        manualTab?.click();
      });

      const manualTitleInput = document.querySelector<HTMLInputElement>("#vibe-new-title");
      const manualComposer = document.querySelector<HTMLElement>(
        '[data-slot="vibe-request-composer"]',
      );
      const manualDescription =
        manualComposer?.querySelector<HTMLTextAreaElement>("#vibe-new-description");
      expect(manualTitleInput).not.toBeNull();
      expect(manualDescription).not.toBeNull();

      // Plain Enter in Title moves focus cleanly to the Brief textarea without submitting.
      await act(async () => {
        manualTitleInput?.focus();
        manualTitleInput?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
      expect(document.activeElement).toBe(manualDescription);
      expect(fixture.createItem).not.toHaveBeenCalled();

      // Mobile keyboard-open toggle for Type & Priority works and stays compact.
      const metaToggle = document.querySelector<HTMLButtonElement>(
        '[data-slot="vibe-manual-meta-compact-toggle"]',
      );
      const metaControls = document.querySelector<HTMLElement>("#vibe-manual-meta-controls");
      expect(metaToggle).not.toBeNull();
      expect(metaToggle?.getAttribute("aria-expanded")).toBe("false");
      expect(metaToggle?.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      expect(metaControls?.className).toContain("max-md:[[data-keyboard-open=true]_&]:hidden");
      await act(async () => {
        metaToggle?.click();
      });
      expect(metaToggle?.getAttribute("aria-expanded")).toBe("true");
      expect(metaControls?.className).not.toContain("max-md:[[data-keyboard-open=true]_&]:hidden");

      // Paste an image into Manual Brief textarea -> inline strip & status feedback render inside the Manual composer.
      const manualImage = new File([new Uint8Array([9, 8, 7, 6])], "manual-spec.png", {
        type: "image/png",
      });
      const manualPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(manualPaste, "clipboardData", {
        value: { files: [manualImage], items: [] },
      });
      await act(async () => {
        manualDescription?.dispatchEvent(manualPaste);
      });

      await vi.waitFor(() => {
        const chip = manualComposer?.querySelector<HTMLElement>(
          '[data-slot="vibe-composer-attachment-chip"]',
        );
        expect(chip?.textContent).toContain("manual-spec.png");
      });
      expect(
        manualComposer?.querySelector('[data-slot="vibe-composer-attachment-count"]')?.textContent,
      ).toBe(`1/${VIBE_MAX_ITEM_ATTACHMENTS}`);
      expect(
        manualComposer?.querySelector('[data-slot="vibe-composer-attachment-feedback"]')
          ?.textContent,
      ).toContain("Pasted manual-spec.png");
      expect(manualComposer?.querySelector('[role="status"]')?.textContent).toContain(
        "Pasted manual-spec.png",
      );

      // Ctrl+Enter submits Manual item with the attached image (and skips during IME composition).
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(manualTitleInput, "Fix composer scroll");
        manualTitleInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        manualDescription?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            ctrlKey: true,
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(fixture.createItem).not.toHaveBeenCalled();

      await act(async () => {
        manualDescription?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await vi.waitFor(() => {
        expect(fixture.createItem).toHaveBeenCalledTimes(1);
      });
      const createdPayload = fixture.createItem.mock.calls[0]?.[0] as {
        readonly input?: {
          readonly title?: string;
          readonly attachments?: ReadonlyArray<{ name: string }>;
        };
      };
      expect(createdPayload?.input?.title).toBe("Fix composer scroll");
      expect(createdPayload?.input?.attachments?.map((a) => a.name)).toEqual(["manual-spec.png"]);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the New Vibe composer, pasted attachment strip, and submit action visible above the mobile keyboard in Auto and Manual modes across light and dark themes",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      const visualViewport = window.visualViewport;
      if (!visualViewport) throw new Error("VisualViewport is required for this browser test");
      const vvHeight = vi.spyOn(visualViewport, "height", "get");
      const vvOffsetTop = vi.spyOn(visualViewport, "offsetTop", "get");
      const wasDark = document.documentElement.classList.contains("dark");

      const instanceId = ProviderInstanceId.make("codex");
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-10T12:00:00.000Z",
        models: [astraModel],
        slashCommands: [],
        skills: [],
      };
      fixture.configs.set(ENV_ID, { providers: [provider], environment: { label: "Studio Mac" } });
      const baseSnapshot = makeSnapshot({ items: [], usesWorktrees: true });
      fixture.boardResult = AsyncResult.success({
        ...baseSnapshot,
        board: { ...baseSnapshot.board, keepWorktreeDefault: false },
      });

      const container = document.createElement("div");
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      const setVisualViewport = async (top: number, heightPx: number) => {
        vvHeight.mockReturnValue(heightPx);
        vvOffsetTop.mockReturnValue(top);
        await act(async () => {
          visualViewport.dispatchEvent(new Event("resize"));
          await new Promise(requestAnimationFrame);
        });
      };

      try {
        await import("../../index.css");
        await page.viewport(375, 812);
        document.documentElement.classList.toggle("dark", false);
        await render();

        const openBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.includes("New"),
        );
        expect(openBtn).toBeDefined();
        await act(async () => {
          openBtn?.click();
        });

        const dialogViewport = document.querySelector<HTMLElement>('[data-slot="dialog-viewport"]');
        const popup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
        expect(dialogViewport).not.toBeNull();
        expect(popup).not.toBeNull();

        // Simulate mobile soft keyboard reducing visualViewport height to 380px.
        const keyboardViewportHeight = 380;
        await setVisualViewport(0, keyboardViewportHeight);
        await vi.waitFor(() => {
          expect(dialogViewport?.getAttribute("data-keyboard-open")).toBe("true");
        });

        // Auto mode: secondary chrome collapses behind compact model toggle; pasting an image keeps chip, textarea, and submit button visible above keyboard.
        const modelToggle = popup?.querySelector<HTMLButtonElement>(
          '[data-slot="vibe-auto-model-compact-toggle"]',
        );
        const modelControls = popup?.querySelector<HTMLElement>("#vibe-auto-model-controls");
        expect(modelToggle).not.toBeNull();
        expect(modelToggle!.getBoundingClientRect().height).toBeGreaterThan(0);
        expect(modelToggle!.getBoundingClientRect().height).toBeLessThanOrEqual(36);
        expect(modelControls!.getBoundingClientRect().height).toBe(0);

        const autoTextarea = popup?.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
        expect(autoTextarea).not.toBeNull();

        const tinyValidPng = Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR4nGNgGAWjAAEAAQQAAR4bV2UAAAAASUVORK5CYII=",
          ),
          (char) => char.charCodeAt(0),
        );
        const shot = new File([tinyValidPng], "mobile-shot.png", {
          type: "image/png",
        });
        const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteEvent, "clipboardData", {
          value: { files: [shot], items: [] },
        });
        await act(async () => {
          autoTextarea?.dispatchEvent(pasteEvent);
        });

        const autoChip = await vi.waitFor(() => {
          const el = popup?.querySelector<HTMLElement>(
            '[data-slot="vibe-composer-attachment-chip"]',
          );
          expect(el).not.toBeNull();
          return el!;
        });
        // The dialog slides in, so measure it only once it has come to rest.
        while (popup!.hasAttribute("data-starting-style") || popup!.getAnimations().length > 0) {
          await settle(20);
        }
        const autoChipRect = autoChip.getBoundingClientRect();
        const autoTextareaRect = autoTextarea!.getBoundingClientRect();
        const autoSubmitBtn = Array.from(popup!.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.includes("Auto-route"),
        )!;
        const autoSubmitRect = autoSubmitBtn.getBoundingClientRect();
        const addImagesBtn = Array.from(popup!.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.includes("Add images"),
        )!;
        const removeBtn = autoChip.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove mobile-shot.png"]',
        )!;
        const desktopHint = popup!.querySelector<HTMLElement>(
          '[data-slot="vibe-composer-desktop-hint"]',
        )!;

        // Visible inside the above-keyboard viewport without clipping or horizontal overflow.
        expect(autoChipRect.top).toBeGreaterThanOrEqual(0);
        expect(autoChipRect.bottom).toBeLessThanOrEqual(keyboardViewportHeight);
        expect(autoTextareaRect.height).toBeGreaterThanOrEqual(72);
        expect(autoTextareaRect.bottom).toBeLessThanOrEqual(keyboardViewportHeight);
        expect(autoSubmitRect.top).toBeGreaterThanOrEqual(0);
        expect(autoSubmitRect.bottom).toBeLessThanOrEqual(keyboardViewportHeight);
        expect(popup!.scrollWidth).toBeLessThanOrEqual(popup!.clientWidth + 1);

        // Compact controls stay proportional (no 44px bloat) and desktop-only hint stays hidden on mobile.
        expect(autoChipRect.height).toBeLessThanOrEqual(40);
        expect(addImagesBtn.getBoundingClientRect().height).toBeLessThanOrEqual(36);
        expect(removeBtn.getBoundingClientRect().height).toBeLessThanOrEqual(28);
        expect(desktopHint.getBoundingClientRect().width).toBe(0);

        // Model controls remain reachable by tapping the compact toggle.
        await act(async () => {
          modelToggle!.click();
        });
        expect(modelControls!.getBoundingClientRect().height).toBeGreaterThan(24);
        await act(async () => {
          modelToggle!.click();
        });

        // Switch to Manual mode in dark theme with keyboard still open.
        document.documentElement.classList.toggle("dark", true);
        const manualTab = popup?.querySelector<HTMLButtonElement>("#vibe-create-tab-manual");
        await act(async () => {
          manualTab?.click();
        });

        const metaToggle = popup?.querySelector<HTMLButtonElement>(
          '[data-slot="vibe-manual-meta-compact-toggle"]',
        );
        const metaControls = popup?.querySelector<HTMLElement>("#vibe-manual-meta-controls");
        const manualDescription =
          popup?.querySelector<HTMLTextAreaElement>("#vibe-new-description");
        const manualChip = popup?.querySelector<HTMLElement>(
          '[data-slot="vibe-composer-attachment-chip"]',
        );
        const manualSubmitBtn = Array.from(
          popup!.querySelectorAll<HTMLButtonElement>("button"),
        ).find((button) => button.textContent?.includes("Add to queue"))!;

        expect(metaToggle!.getBoundingClientRect().height).toBeGreaterThan(0);
        expect(metaToggle!.getBoundingClientRect().height).toBeLessThanOrEqual(36);
        expect(metaControls!.getBoundingClientRect().height).toBe(0);
        expect(manualChip).not.toBeNull();
        expect(manualChip!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          keyboardViewportHeight,
        );
        expect(manualDescription!.getBoundingClientRect().height).toBeGreaterThanOrEqual(64);
        expect(manualSubmitBtn.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          keyboardViewportHeight,
        );
        expect(popup!.scrollWidth).toBeLessThanOrEqual(popup!.clientWidth + 1);

        // Desktop viewport (1280x800): keyboard clears, full controls render directly without compact toggles, and desktop hint is visible.
        await page.viewport(1280, 800);
        await setVisualViewport(0, 800);
        await vi.waitFor(() => {
          expect(dialogViewport?.getAttribute("data-keyboard-open")).toBeNull();
        });
        expect(metaToggle!.getBoundingClientRect().height).toBe(0);
        expect(metaControls!.getBoundingClientRect().height).toBeGreaterThan(24);
        expect(
          popup!
            .querySelector<HTMLElement>('[data-slot="vibe-composer-desktop-hint"]')!
            .getBoundingClientRect().width,
        ).toBeGreaterThan(0);
        expect(popup!.scrollWidth).toBeLessThanOrEqual(popup!.clientWidth + 1);

        // Pasting 6+ images on desktop wraps the attachment strip past 2 rows and auto-scrolls vertically
        // so the newest pasted chip remains fully visible inside the strip viewport.
        for (let index = 2; index <= 7; index += 1) {
          const extraShot = new File([tinyValidPng], `desktop-shot-${index}.png`, {
            type: "image/png",
          });
          const extraPaste = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(extraPaste, "clipboardData", {
            value: { files: [extraShot], items: [] },
          });
          await act(async () => {
            manualDescription?.dispatchEvent(extraPaste);
          });
          await vi.waitFor(() => {
            expect(
              popup?.querySelectorAll('[data-slot="vibe-composer-attachment-chip"]'),
            ).toHaveLength(index);
          });
        }
        const desktopStrip = popup?.querySelector<HTMLElement>(
          '[data-slot="vibe-composer-attachments"]',
        );
        const desktopChips = Array.from(
          popup?.querySelectorAll<HTMLElement>('[data-slot="vibe-composer-attachment-chip"]') ?? [],
        );
        const newestChip = desktopChips[desktopChips.length - 1];
        expect(desktopStrip).not.toBeNull();
        expect(newestChip).not.toBeNull();
        expect(desktopStrip!.scrollHeight).toBeGreaterThan(desktopStrip!.clientHeight);
        expect(desktopStrip!.scrollTop).toBeGreaterThan(0);
        const desktopStripRect = desktopStrip!.getBoundingClientRect();
        const newestChipRect = newestChip!.getBoundingClientRect();
        expect(newestChipRect.top).toBeGreaterThanOrEqual(desktopStripRect.top - 1);
        expect(newestChipRect.bottom).toBeLessThanOrEqual(desktopStripRect.bottom + 1);
      } finally {
        vvHeight.mockRestore();
        vvOffsetTop.mockRestore();
        document.documentElement.classList.toggle("dark", wasDark);
        await unmount();
        container.remove();
      }
    },
  );

  it("shows Deploying status badge during active deploys and excludes shipped worktree items from Done count", async () => {
    const items = [
      { ...makeItem("merging", "merging"), workspaceKind: "worktree" as const },
      { ...makeItem("ready", "ready-to-release"), workspaceKind: "worktree" as const },
      { ...makeItem("shipped", "done"), workspaceKind: "worktree" as const },
    ];
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items }),
      usesWorktrees: true,
      activeDeployCount: 1,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const header = container.querySelector("header")!;
      const badge = header.querySelector('[data-testid="vibe-board-status-badge"]');
      expect(badge?.textContent?.trim()).toBe("Deploying");
      expect(badge?.getAttribute("aria-label")).toBe(
        "Deploying — 1 deployment queued or running, 1 active agent running",
      );
      // Deploying label is shown once in the header; desktop Merge button does not repeat "Deploying".
      expect(header.textContent?.match(/Deploying/g)).toHaveLength(1);
      const releaseButtons = [...header.querySelectorAll("button")].filter((button) =>
        button.textContent?.includes("Merge"),
      );
      expect(releaseButtons).toHaveLength(1);
      for (const button of releaseButtons) {
        expect(button.textContent).not.toContain("Deploying");
      }

      // Staged column counts merging + ready-to-release (2), while shipped worktree item moves to Merged archive (1).
      const doneHeading = Array.from(container.querySelectorAll("span")).find(
        (el) => el.textContent === "Staged",
      );
      expect(doneHeading?.nextElementSibling?.textContent?.trim()).toBe("2");
      expect(container.textContent).toContain("Merged archive (1)");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("opens each provider's account list from ProviderUsageBar, with an environment-scoped confirmation for Codex", async () => {
    const claudePrimary: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      supportsAccountSwitch: true,
      auth: { status: "authenticated", email: "work@example.com" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [
        { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const claudeSecondary: ServerProvider = {
      ...claudePrimary,
      instanceId: ProviderInstanceId.make("claude_2"),
      displayName: "Claude 2",
      auth: { status: "authenticated", email: "home@example.com" },
    };
    const codexProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      supportsAccountSwitch: true,
      auth: { status: "authenticated", email: "dev@example.com" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      pastAccounts: [
        {
          id: "past-1",
          email: "old@example.com",
          windows: [],
          usageReportedAt: null,
          lastSignedInAt: "2026-12-01T12:00:00.000Z",
        },
      ],
    };

    const deepCode: ServerProvider = {
      ...codexProvider,
      instanceId: ProviderInstanceId.make("deepcode"),
      driver: ProviderDriverKind.make("deepcode"),
      displayName: "Deep Code",
      auth: { status: "unauthenticated" },
      models: [],
    };
    fixture.providerInstances = {
      [claudeSecondary.instanceId]: {
        driver: claudeSecondary.driver,
        displayName: claudeSecondary.displayName,
        config: {},
      },
    };

    const REMOTE_ENV_ID = "env-remote" as EnvironmentId;
    const savedKey = (name: string, id: string): ProviderApiKeyAccounts => ({
      activeAccountId: null,
      accounts: [{ id, name, credentialId: id, baseUrl: "https://example.com", keySuffix: "1234" }],
    });
    fixture.keyAccountsByEnvironment.set(ENV_ID, {
      [deepCode.instanceId]: savedKey("Local key", "local"),
    });
    fixture.keyAccountsByEnvironment.set(REMOTE_ENV_ID, {
      [deepCode.instanceId]: savedKey("Remote key", "remote"),
    });
    const remoteClaude: ServerProvider = { ...claudePrimary, auth: { status: "unauthenticated" } };
    const remoteDeepCode = { ...deepCode, displayName: "Deep Code Work" };
    fixture.configs = new Map([
      [
        ENV_ID,
        {
          providers: [codexProvider, claudePrimary, claudeSecondary, deepCode],
          environment: { label: "Studio Mac" },
        },
      ],
      [
        REMOTE_ENV_ID,
        {
          providers: [codexProvider, remoteClaude, remoteDeepCode],
          environment: { label: "Remote Workstation" },
        },
      ],
    ]);
    fixture.projects.push({ ...fixture.projects[0]!, environmentId: REMOTE_ENV_ID });
    fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    const clickByText = async (text: string) => {
      const button = [...document.querySelectorAll("button")].find(
        (el) => el.textContent?.trim() === text,
      );
      if (!button) throw new Error(`Missing button: ${text}`);
      await act(async () => button.click());
    };

    try {
      await render();

      // 1. Clicking Claude usage badge -> Switch account opens ClaudeAccountsPanel (not confirmation dialog).
      const claudeTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="claudeAgent"]',
      );
      expect(claudeTrigger).not.toBeNull();
      await act(async () => claudeTrigger!.click());
      await clickByText("Switch account");

      expect(document.querySelector("[data-claude-accounts-panel]")).not.toBeNull();
      expect(document.body.textContent).not.toContain("Sign out and switch provider account?");
      // Re-auth link is still available for the Claude account even though Builder is on Codex.
      expect(document.body.textContent).toContain("Sign in to Claude with a different login");

      const secondAccount = document.querySelector<HTMLButtonElement>(
        '[data-claude-account="claude_2"] button[aria-label="Use account Claude 2"]',
      );
      expect(secondAccount).not.toBeNull();
      await act(async () => secondAccount!.click());
      // Collapsed summary reflects the updated draft and exposes inline Apply without expanding.
      expect(
        container.querySelector('[data-testid="vibe-board-models-toggle"]')?.textContent,
      ).toContain("Sonnet 4.6");
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });
      expect(container.querySelector('[aria-label="Builder model"]')?.textContent).toContain(
        "Sonnet 4.6",
      );
      expect(fixture.updateBoard).not.toHaveBeenCalled();
      expect(fixture.startProviderAccountSwitch).not.toHaveBeenCalled();

      const deepCodeTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="deepcode"]',
      );
      expect(deepCodeTrigger).not.toBeNull();
      await act(async () => deepCodeTrigger!.click());
      await clickByText("Switch account");
      expect(document.body.textContent).toContain("Switch Deep Code account");
      expect(document.body.textContent).not.toContain("Sign out and switch provider account?");
      const closeKeys = document.querySelector<HTMLButtonElement>(
        '[role="dialog"] button[aria-label="Close"]',
      );
      expect(closeKeys).not.toBeNull();
      await act(async () => closeKeys!.click());

      // Codex holds one login: its list adds the past ones, and replacing the
      // current one is confirmed for this board's environment, not a peer's.
      const codexTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="codex"]',
      );
      expect(codexTrigger).not.toBeNull();
      await act(async () => codexTrigger!.click());
      await clickByText("Switch account");
      expect(document.querySelectorAll("[data-provider-past-account]")).toHaveLength(1);
      expect(document.body.textContent).not.toContain("old@example.com");
      await clickByText("Switch user");

      expect(document.body.textContent).toContain("Sign out and switch provider account?");
      expect(document.body.textContent).toContain("Studio Mac");
      expect(document.body.textContent).not.toContain("Remote Workstation");

      await clickByText("Sign out and continue");
      expect(fixture.startProviderAccountSwitch).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { instanceId: codexProvider.instanceId, intent: "reauthenticate" },
      });

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          builder: { instanceId: remoteClaude.instanceId, model: "claude-sonnet-4-6" },
        }),
      );
      await render(REMOTE_ENV_ID);
      expect(document.querySelector("[data-provider-account-switch-overlay]")).toBeNull();
      const remoteCodexTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="codex"]',
      );
      expect(remoteCodexTrigger).not.toBeNull();
      await act(async () => remoteCodexTrigger!.click());
      await clickByText("Switch account");
      await clickByText("Switch user");
      expect(document.body.textContent).toContain("Remote Workstation");
      await clickByText("Sign out and continue");
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: { instanceId: codexProvider.instanceId, intent: "reauthenticate" },
      });

      fixture.startProviderAccountSwitch.mockResolvedValueOnce({
        _tag: "Success",
        value: {
          id: "claude-first-login",
          message: "Could not sign in",
          previousAccountLabel: null,
          currentAccountLabel: null,
          startedAt: "2026-12-10T12:00:00.000Z",
          updatedAt: "2026-12-10T12:00:00.000Z",
          instanceId: remoteClaude.instanceId,
          driver: remoteClaude.driver,
          intent: "sign-in",
          status: "failed",
          authUrl: null,
        },
      });
      const remoteClaudeTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="claudeAgent"]',
      )!;
      await act(async () => remoteClaudeTrigger.click());
      await clickByText("Switch account");
      expect(document.body.textContent).toContain("Builder on Remote Workstation");
      expect(document.querySelector('[data-claude-account="claudeAgent"]')?.textContent).toContain(
        "Signed out · Selected",
      );
      await clickByText("Sign in");
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: { instanceId: remoteClaude.instanceId, intent: "sign-in" },
      });
      await clickByText("Try again");
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: { instanceId: remoteClaude.instanceId, intent: "sign-in" },
      });
      expect(document.body.textContent).not.toContain("Sign out and switch provider account?");

      const remoteKeyTrigger = container.querySelector<HTMLButtonElement>(
        '[data-provider-usage-compact-driver="deepcode"]',
      )!;
      await act(async () => remoteKeyTrigger.click());
      await clickByText("Switch account");
      expect(document.body.textContent).toContain("Deep Code Work on Remote Workstation");
      expect(document.body.textContent).toContain("Remote key");
      expect(document.body.textContent).not.toContain("Local key");
      await clickByText("Use this key");
      expect(fixture.updateProviderSettings).toHaveBeenLastCalledWith({
        environmentId: REMOTE_ENV_ID,
        input: {
          patch: {
            providerApiKeyAccountAction: {
              action: "select",
              instanceId: deepCode.instanceId,
              id: "remote",
            },
          },
        },
      });
      // Return to the local board with distinct Builder and Reviewer models.
      const opus = {
        slug: "claude-opus-4-6",
        name: "Opus 4.6",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              type: "select" as const,
              id: "reasoningEffort",
              label: "Reasoning",
              currentValue: "low",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      };
      const claudeWithModels = { ...claudePrimary, models: [...claudePrimary.models, opus] };
      const localConfig = fixture.configs.get(ENV_ID)!;
      fixture.configs = new Map(fixture.configs).set(ENV_ID, {
        ...localConfig,
        providers: [claudeWithModels],
      });
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          builder: { instanceId: claudePrimary.instanceId, model: "claude-sonnet-4-6" },
          reviewer: { instanceId: claudePrimary.instanceId, model: opus.slug },
        }),
      );
      await render(ENV_ID);
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });
      expect(
        container.querySelector('button[aria-label="Builder provider account"]'),
      ).not.toBeNull();
      const reviewerTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Reviewer provider account"]',
      )!;
      await act(async () => reviewerTrigger.click());
      expect(document.body.textContent).toContain("Reviewer on Studio Mac");
      await clickByText("Add account");
      expect(fixture.createClaudeAccount).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {},
      });

      const addedId = ProviderInstanceId.make("claude_added");
      fixture.providerInstances = {
        ...fixture.providerInstances,
        [addedId]: { driver: claudeWithModels.driver, displayName: "Claude 3", config: {} },
      };
      fixture.startProviderAccountSwitch.mockResolvedValueOnce({
        _tag: "Success",
        value: {
          id: "added-account-login",
          instanceId: addedId,
          driver: claudeWithModels.driver,
          status: "succeeded",
          intent: "sign-in",
          message: null,
          authUrl: null,
          previousAccountLabel: null,
          currentAccountLabel: null,
          startedAt: "2026-12-10T12:00:00.000Z",
          updatedAt: "2026-12-10T12:00:00.000Z",
        },
      });
      fixture.configs = new Map(fixture.configs).set(ENV_ID, {
        ...localConfig,
        providers: [
          claudeWithModels,
          { ...claudeWithModels, instanceId: addedId, displayName: "Claude 3" },
        ],
      });
      await render(ENV_ID);
      expect(fixture.startProviderAccountSwitch).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { instanceId: addedId, intent: "sign-in" },
      });
      expect(container.querySelector('[aria-label="Reviewer model"]')?.textContent).toContain(
        "Opus 4.6",
      );
      expect(container.querySelector('[aria-label="Builder model"]')?.textContent).toContain(
        "Sonnet 4.6",
      );
      await clickByText("Apply");
      expect(fixture.updateBoard.mock.calls.at(-1)?.[0]).toMatchObject({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          reviewerModelSelection: expect.objectContaining({
            instanceId: addedId,
            model: opus.slug,
            options: [{ id: "reasoningEffort", value: "high" }],
          }),
        }),
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("hides unconfirmed paused review grades on board cards while showing confirmed grades", async () => {
    const pausedItemId = "vibe-item-paused" as VibeItemId;
    const confirmedItemId = "vibe-item-confirmed" as VibeItemId;
    const pausedItem: VibeItem = {
      ...makeItem(pausedItemId, "needs-you"),
      title: "Paused review card",
      reviewRound: 1,
      attention: {
        kind: "reviewer-edited",
        message: "Files changed during the review.",
        at: "2026-12-10T11:05:00.000Z",
        reviewerEditPause: { id: "pause-1", source: "review", verificationFailed: false },
      },
    };
    const confirmedItem: VibeItem = {
      ...makeItem(confirmedItemId, "ready-to-release"),
      title: "Confirmed review card",
      reviewRound: 1,
    };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [pausedItem, confirmedItem],
        reviews: [
          {
            reviewId: "review-paused" as VibeReview["reviewId"],
            itemId: pausedItemId,
            round: 1,
            reviewerThreadId: "thread-r1" as ThreadId,
            status: "paused",
            targetGrade: "A",
            grades: [{ discipline: "Programming", grade: "A+", findings: "" }],
            summary: "Looks great.",
            reviewedCommit: null,
            createdAt: "2026-12-10T11:01:00.000Z",
            completedAt: null,
          },
          {
            reviewId: "review-confirmed" as VibeReview["reviewId"],
            itemId: confirmedItemId,
            round: 1,
            reviewerThreadId: "thread-r2" as ThreadId,
            status: "passed",
            targetGrade: "A",
            grades: [{ discipline: "Programming", grade: "A", findings: "" }],
            summary: "Passed.",
            reviewedCommit: null,
            createdAt: "2026-12-10T11:02:00.000Z",
            completedAt: "2026-12-10T11:03:00.000Z",
          },
        ],
      }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const pausedCard = container
        .querySelector<HTMLElement>(`#vibe-item-card-${pausedItemId}`)
        ?.closest("div.group");
      const confirmedCard = container
        .querySelector<HTMLElement>(`#vibe-item-card-${confirmedItemId}`)
        ?.closest("div.group");
      expect(pausedCard?.textContent).toContain("Paused review card");
      expect(pausedCard?.textContent).not.toContain("Last A+");
      expect(confirmedCard?.textContent).toContain("Confirmed review card");
      expect(confirmedCard?.textContent).toContain("Last A");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("warns on every board while the scheduler is stuck, naming this board's item", async () => {
    const stuckItem: VibeItem = { ...makeItem("item-stuck-1", "working"), title: "Stuck feature" };
    const baseSnapshot = makeSnapshot({ items: [stuckItem] });
    fixture.boardResult = AsyncResult.success({
      ...baseSnapshot,
      schedulerStall: {
        since: "2026-12-10T08:03:25.000Z",
        phase: "item",
        itemId: stuckItem.itemId,
        itemStatus: "working",
      },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const banner = container.querySelector('[data-testid="vibe-scheduler-stall-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.getAttribute("role")).toBe("alert");
      expect(banner?.textContent).toContain("“Stuck feature”");
      expect(banner?.textContent).toContain("restart Solla");
      const alerts = container.querySelector('[data-testid="vibe-board-alerts"]');
      expect(alerts?.firstElementChild).toBe(banner);

      fixture.boardResult = AsyncResult.success(baseSnapshot);
      await render();
      expect(container.querySelector('[data-testid="vibe-scheduler-stall-banner"]')).toBeNull();
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("links unconfirmed interrupted chats and lets the user confirm stopped to release the hold", async () => {
    fixture.clearInterruptHold.mockClear();
    const workerThreadId = "thread-paused-worker-1" as ThreadId;
    const pausedItem: VibeItem = {
      ...makeItem("item-paused-1", "queued"),
      title: "Paused feature",
      workerThreadId,
    };
    const baseSnapshot = makeSnapshot({ items: [pausedItem] });
    fixture.boardResult = AsyncResult.success({
      ...baseSnapshot,
      pendingInterrupts: true,
      interruptStopUnconfirmed: true,
      unconfirmedInterruptThreadIds: [workerThreadId],
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const holdBanner = container.querySelector('[data-testid="vibe-queue-hold-banner"]');
      expect(holdBanner).not.toBeNull();
      expect(holdBanner?.children).toHaveLength(2);
      expect(holdBanner?.className).toContain("border-amber-500/35");
      expect(holdBanner?.className).not.toContain("border-rose-500/35");
      const holdRegion = container.querySelector('[role="status"][aria-label="Queue hold"]');
      expect(holdRegion).not.toBeNull();
      expect(holdRegion?.querySelector("a")).toBeNull();
      const chatGroup = holdBanner?.querySelector('[role="group"][aria-label="Interrupted chats"]');
      expect(chatGroup).not.toBeNull();
      expect(chatGroup?.parentElement).toBe(holdRegion?.parentElement);
      const chatLink = chatGroup?.querySelector("a");
      expect(chatLink?.querySelector(".truncate")?.textContent).toBe("Paused feature");
      expect(chatLink?.textContent).toContain("(Builder)");
      expect(chatLink?.className).toContain("min-w-0");
      expect(chatLink?.className).toContain("max-w-full");
      expect(chatLink?.className).toContain("rounded-full");
      expect(chatLink?.className).not.toContain("bg-background/80");
      expect(chatLink?.className).toContain("focus-visible:ring-2");
      expect(chatLink?.className).toContain("focus-visible:ring-offset-1");
      expect(chatLink?.className).toContain("pointer-coarse:after:min-h-9");

      const actions = holdBanner?.querySelector('[data-testid="vibe-queue-hold-actions"]');
      expect(actions).not.toBeNull();
      expect(actions?.className).toContain("min-w-0");
      expect(actions?.className).toContain("max-w-full");
      expect(actions?.className).not.toContain("shrink-0");

      const releaseButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.includes("Confirm stopped & release hold"));
      expect(releaseButton).toBeDefined();
      await act(async () => {
        releaseButton!.click();
      });
      expect(fixture.clearInterruptHold).toHaveBeenCalledTimes(1);
    } finally {
      await unmount();
      container.remove();
    }
  });

  const stoppedPriorityMerge = (): VibeItem => ({
    ...makeItem("merge-blocker", "needs-you"),
    title: "Fix release conflict",
    mergePriority: true,
    attention: {
      kind: "turn-failed",
      message: "The provider returned an error before the merge was resolved.",
      at: "2026-12-16T11:00:00.000Z",
    },
    mergeResolution: {
      source: "release-kickback",
      targetBranch: "main",
      conflictFiles: ["src/auth.ts", "src/session.ts"],
      reviewedCommit: "0123456789abcdef0123456789abcdef01234567",
      detail: "Merging conflicts with main.",
      since: "2026-12-16T10:00:00.000Z",
    },
  });

  it("says a queued priority merge starts on its own, and Escalate needs no swap while only merges parked behind it fill the slots", async () => {
    const queuedBlocker: VibeItem = {
      ...stoppedPriorityMerge(),
      status: "queued",
      attention: null,
    };
    const parked = (id: string): VibeItem => ({
      ...makeItem(id, "merging"),
      workspaceKind: "worktree",
    });
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        usesWorktrees: true,
        items: [queuedBlocker, parked("parked-a"), parked("parked-b")],
      }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const region = container.querySelector('[role="status"][aria-label="Queue hold"]');
      expect(region?.textContent).toContain(
        "It starts next. If every agent slot is busy, Vibe pauses a running ticket for it. Other board work waits until it lands.",
      );
      expect(region?.textContent).not.toContain("paused until the blocker is resolved");

      const escalate = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-queue-hold-actions"] [data-testid="vibe-hold-escalate-merge-blocker"]',
      );
      expect(escalate).not.toBeNull();
      await act(async () => escalate!.click());
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Escalate this merge?");
      // The two parked merges do not fill the board's two slots.
      expect(dialog?.textContent).not.toContain("All agent slots are busy");
      expect(dialog?.textContent).not.toContain("Every agent slot is busy");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("does not count merges parked behind a running blocker as agents in the status light", async () => {
    const runningBlocker: VibeItem = {
      ...stoppedPriorityMerge(),
      status: "working",
      attention: null,
      workspaceKind: "worktree",
    };
    const parked = (id: string): VibeItem => ({
      ...makeItem(id, "merging"),
      workspaceKind: "worktree",
    });
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        usesWorktrees: true,
        items: [runningBlocker, parked("parked-a"), parked("parked-b")],
      }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const statusLight = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-status-light"]',
      )!;
      expect(statusLight.getAttribute("aria-label")).toContain("1 active agent running");
      await act(async () => statusLight.click());
      const popover = document.querySelector<HTMLElement>(
        '[data-testid="vibe-board-status-popover"]',
      )!;
      expect(popover.textContent).toContain("Running");
      expect(popover.textContent).toContain("1/2 agents");
      expect(popover.textContent).not.toContain("3/2");
      expect(popover.textContent).not.toContain("3 active agents");
      await act(async () => statusLight.click());
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("says what the blocker waits for and what is done about it, not that other chats are stopping", async () => {
    const blocker: VibeItem = {
      ...makeItem("merge-blocker", "waiting-resource"),
      title: "Fix release conflict",
      mergePriority: true,
    };
    const snapshot: VibeBoardSnapshot = {
      ...makeSnapshot({ items: [blocker, makeItem("held", "queued")] }),
      pendingInterrupts: true,
      blockerInterrupts: false,
    };
    const waiting: Partial<VibeBoardSnapshot> = {
      blockerWait: {
        itemId: blocker.itemId,
        cause: {
          kind: "resource",
          resources: [VibeHostResourceName.make("CPU")],
          pausing: NonNegativeInt.make(1),
        },
      },
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    const show = async (next: Partial<VibeBoardSnapshot>) => {
      fixture.boardResult = AsyncResult.success({ ...snapshot, ...next });
      await render();
      return container.querySelector('[role="status"][aria-label="Queue hold"]')?.textContent;
    };
    try {
      expect(await show(waiting)).toBe(
        "Priority merge blocker · Fix release conflictWaiting for CPU. Pausing 1 ticket to free it. Other board work waits until it lands.",
      );
      // One of the chats that must stop first is its own.
      expect(
        await show({
          items: [{ ...blocker, status: "queued" }],
          blockerInterrupts: true,
        }),
      ).toContain("Its own chat is still stopping.");
      // A chat that never confirms it stopped needs the owner, so that is said as well.
      expect(await show({ ...waiting, interruptStopUnconfirmed: true })).toMatch(
        /Waiting for CPU\..* A provider stop could not be confirmed\./u,
      );
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("keeps a stopped priority merge holding the board, says why, and offers its hold decisions", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [stoppedPriorityMerge(), makeItem("waiting", "queued")] }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const banner = container.querySelector('[data-testid="vibe-queue-hold-banner"]');
      expect(banner?.className).toContain("border-rose-500/35");
      const region = container.querySelector('[role="status"][aria-label="Queue hold"]');
      expect(region?.textContent).toContain("Priority merge blocker · Fix release conflict");
      expect(region?.textContent).toContain("It stopped before landing and still holds the board.");
      expect(container.querySelector('[data-testid="vibe-queue-hold-reason"]')?.textContent).toBe(
        "Stopped: The Builder ran into an error, so retry to let it carry on.",
      );
      const actions = container.querySelector('[data-testid="vibe-queue-hold-actions"]');
      expect(
        [...(actions?.querySelectorAll("button") ?? [])].map((button) =>
          button.textContent?.trim(),
        ),
      ).toEqual(["Open blocker", "Escalate", "Veto hold", "Cancel blocker"]);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the stopped priority-merge banner within phone and desktop widths in light and dark",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const hadDark = document.documentElement.classList.contains("dark");
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ items: [stoppedPriorityMerge(), makeItem("waiting", "queued")] }),
      );
      const board = renderBoard(container);
      try {
        for (const dark of [false, true]) {
          document.documentElement.classList.toggle("dark", dark);
          for (const [width, height] of [
            [375, 760],
            [1280, 800],
          ] as const) {
            await page.viewport(width, height);
            await board.render();
            const banner = container.querySelector<HTMLElement>(
              '[data-testid="vibe-queue-hold-banner"]',
            );
            expect(banner).not.toBeNull();
            expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
            const actions = [
              ...container.querySelectorAll<HTMLButtonElement>(
                '[data-testid="vibe-queue-hold-actions"] button',
              ),
            ];
            expect(actions.length).toBe(4);
            for (const button of actions) {
              const rect = button.getBoundingClientRect();
              expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
              // Compact controls stay compact on phones too.
              expect(rect.height).toBeLessThan(36);
            }
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        await board.unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry gives the text of the hold and stuck banners a comfortable width however long the ticket title is",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const capture = import.meta.env.VITE_CAPTURE_BOARD_STRIPS as string | undefined;
      // Long enough to leave the detail a narrow column beside it at 1548px.
      const longTitle =
        "Invoice export · A report that crashes or is closed early loses its last pages and locks the file; save it twice";
      const longestTitle = `${longTitle}, keep every line item in the order it was added, and check page breaks before sending`;
      const blockerWith = (title: string): VibeItem => ({
        ...stoppedPriorityMerge(),
        title,
        attention: {
          kind: "merge-blocked",
          message: "The release check of 3 tickets failed.",
          at: "2026-12-16T11:00:00.000Z",
        },
      });
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const wasDark = document.documentElement.classList.contains("dark");
      const { render, unmount } = renderBoard(container);
      const oneLine = 17;
      const problems: string[] = [];
      try {
        for (const width of [1548, 1280, 900, 800, 768, 430, 375, 320]) {
          await act(async () => page.viewport(width, 700));
          for (const length of [20, 50, 70, 90, longTitle.length, 140, longestTitle.length]) {
            const blocker = blockerWith(longestTitle.slice(0, length).trim());
            fixture.boardResult = AsyncResult.success({
              ...makeSnapshot({ items: [blocker, makeItem("waiting", "queued")] }),
              schedulerStall: {
                since: "2026-12-10T08:03:25.000Z",
                phase: "item" as const,
                itemId: blocker.itemId,
                itemStatus: "working" as const,
              },
            });
            await render();
            if (capture && length === longTitle.length && [1548, 800, 375].includes(width)) {
              for (const theme of ["light", "dark"]) {
                document.documentElement.classList.toggle("dark", theme === "dark");
                await page.screenshot({
                  element: container.querySelector('[data-testid="vibe-board-alerts"]')!,
                  path: `../../../../../.solla-cache/board-strips/${capture}/long-title-${width}-${theme}.png`,
                });
              }
            }

            for (const name of ["queue-hold", "scheduler-stall"]) {
              const strip = container.querySelector<HTMLElement>(
                `[data-testid="vibe-${name}-banner"]`,
              )!;
              const slot = (key: string) =>
                strip.querySelector<HTMLElement>(`[data-slot="vibe-board-strip-${key}"]`);
              const check = (ok: boolean, problem: string) => {
                if (!ok) problems.push(`${name} at ${width}px, ${length} characters: ${problem}`);
              };
              const title = slot("title")!;
              const detail = slot("detail")!;
              const titleBox = title.getBoundingClientRect();
              const detailBox = detail.getBoundingClientRect();
              const stripBox = strip.getBoundingClientRect();
              const padding = Number.parseFloat(getComputedStyle(strip).paddingRight);
              const innerRight = stripBox.right - padding;

              // Beside the title only when each sentence fits on one line, otherwise under it.
              const beside = detailBox.top < titleBox.bottom - 0.5;
              const sentences = detail.children.length > 0 ? [...detail.children] : [detail];
              const tallest = Math.max(
                ...sentences.map((sentence) => sentence.getBoundingClientRect().height),
              );
              check(
                !beside || (tallest <= oneLine && detailBox.left >= titleBox.right),
                `the detail is squeezed to ${Math.round(detailBox.width)}px beside the title`,
              );
              // A short title still shares its row when there is room.
              if (length === 20 && width === 1548) check(beside, "the detail left the title's row");

              // The buttons never take more than half the strip from the text.
              const column = strip.firstElementChild!.getBoundingClientRect();
              check(
                width < 768 || column.width >= (stripBox.width - 2 * padding) / 2 - 1,
                `the text is squeezed to ${Math.round(column.width)}px beside the buttons`,
              );

              // Nothing spills out, and nothing is cut off without a way to read it.
              for (const element of [document.documentElement, strip, detail, ...sentences]) {
                check(
                  element.scrollWidth <= element.clientWidth + 1 &&
                    (element === document.documentElement ||
                      element.scrollHeight <= element.clientHeight + 1),
                  `${element.getAttribute("data-testid") ?? element.tagName} spills out`,
                );
              }
              if (name === "queue-hold") {
                check(titleBox.height <= 2 * oneLine, "the title takes more than two lines");
                check(
                  title.title === `Priority merge blocker · ${blocker.title}`,
                  "the whole title is not shown on hover",
                );
              } else {
                check(title.scrollHeight <= title.clientHeight + 1, "the title is cut off");
              }

              const buttons = [...(slot("actions")?.querySelectorAll("button") ?? [])].map(
                (button) => button.getBoundingClientRect(),
              );
              check(buttons.length === (name === "queue-hold" ? 4 : 0), "buttons are missing");
              for (const [index, box] of buttons.entries()) {
                check(
                  box.left >= stripBox.left + padding - 1 &&
                    box.right <= innerRight + 1 &&
                    box.top >= stripBox.top &&
                    box.bottom <= stripBox.bottom,
                  "a button leaves the strip",
                );
                const next = buttons[index + 1];
                check(
                  (next !== undefined && next.top === box.top) ||
                    Math.abs(box.right - innerRight) <= 1,
                  "a row of buttons does not end at the strip's right edge",
                );
              }
            }
          }
        }
        expect(problems).toEqual([]);
      } finally {
        document.documentElement.classList.toggle("dark", wasDark);
        await unmount();
        container.remove();
      }
    },
  );

  it("renders a single unified rose hold banner for working and merging priority merge blockers", async () => {
    const priorityBlocker: VibeItem = {
      ...makeItem("merge-blocker", "working"),
      title: "Fix release conflict",
      mergePriority: true,
    };
    const waitingItem = makeItem("waiting", "queued");
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [priorityBlocker, waitingItem] }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      for (const status of ["working", "merging"] as const) {
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({ items: [{ ...priorityBlocker, status }, waitingItem] }),
        );
        await render();

        const holdBanner = container.querySelector('[data-testid="vibe-queue-hold-banner"]');
        expect(holdBanner).not.toBeNull();
        expect(holdBanner?.className).toContain("border-rose-500/35");
        expect(holdBanner?.className).toContain("bg-rose-500/10");
        expect(holdBanner?.className).not.toContain("border-amber-500/35");

        const holdRegions = container.querySelectorAll('[role="status"][aria-label="Queue hold"]');
        expect(holdRegions).toHaveLength(1);
        const holdRegion = holdRegions[0]!;
        expect(holdRegion.textContent).toContain("Priority merge blocker · Fix release conflict");
        expect(holdRegion.textContent).toContain(
          "It is running now. Other board work waits until it lands.",
        );
        const heading = holdRegion.querySelector(".font-semibold");
        expect(heading?.className).toContain("line-clamp-2");
        expect(heading?.className).toContain("wrap-anywhere");
        expect(heading?.getAttribute("title")).toBe(
          "Priority merge blocker · Fix release conflict",
        );
        expect(holdRegion.textContent).not.toContain("deploy blocker");
        expect(container.textContent).not.toContain("Inspect blocker");

        const blockerButtons = Array.from(
          container.querySelectorAll<HTMLButtonElement>("button"),
        ).filter((button) => /Open blocker|Inspect blocker/.test(button.textContent ?? ""));
        expect(blockerButtons).toHaveLength(1);
        expect(blockerButtons[0]?.textContent?.trim()).toBe("Open blocker");
      }

      const openBlockerButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.trim() === "Open blocker");
      await act(async () => {
        openBlockerButton!.click();
      });
      const detailDialog = container.querySelector('[role="dialog"][aria-label="Item details"]');
      expect(detailDialog?.textContent).toContain("Fix release conflict");
      expect(detailDialog?.getAttribute("data-activation-hold")).toBe("");

      // Opening a held sibling item surfaces the named priority blocker and how to release it.
      const waitingCard = Array.from(container.querySelectorAll<HTMLElement>("button")).find((el) =>
        el.textContent?.includes("waiting"),
      );
      expect(waitingCard).toBeDefined();
      await act(async () => {
        waitingCard!.click();
      });
      const heldDialog = container.querySelector('[role="dialog"][aria-label="Item details"]');
      expect(heldDialog?.getAttribute("data-activation-hold")).toBe(
        "Fix release conflict (merge-blocker) is a priority merge and holds this board until it lands. Wait for it to finish, or move it back to Queue first to Cancel blocker or Veto hold; it keeps the hold there.",
      );
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("keeps interrupt-hold controls in the unified banner alongside an active priority merge blocker and in pending-interrupts-only mode", async () => {
    fixture.clearInterruptHold.mockClear();
    const workerThreadId = "thread-interrupt-1" as ThreadId;
    const priorityBlocker: VibeItem = {
      ...makeItem("merge-blocker-int", "reviewing"),
      title: "Resolve merge hold",
      mergePriority: true,
    };
    const pausedItem: VibeItem = {
      ...makeItem("paused-during-merge", "queued"),
      title: "Interrupted task",
      workerThreadId,
    };
    const baseSnapshot = makeSnapshot({ items: [priorityBlocker, pausedItem] });
    fixture.boardResult = AsyncResult.success({
      ...baseSnapshot,
      pendingInterrupts: true,
      interruptStopUnconfirmed: true,
      unconfirmedInterruptThreadIds: [workerThreadId],
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const holdBanner = container.querySelector('[data-testid="vibe-queue-hold-banner"]');
      expect(holdBanner?.children).toHaveLength(2);
      expect(holdBanner?.className).toContain("border-rose-500/35");
      expect(holdBanner?.className).not.toContain("border-amber-500/35");

      const holdRegions = container.querySelectorAll('[role="status"][aria-label="Queue hold"]');
      expect(holdRegions).toHaveLength(1);
      expect(holdRegions[0]?.textContent).toContain("Priority merge blocker · Resolve merge hold");
      expect(holdRegions[0]?.querySelector("a")).toBeNull();
      const chatGroup = holdBanner?.querySelector('[role="group"][aria-label="Interrupted chats"]');
      expect(chatGroup).not.toBeNull();
      expect(chatGroup?.parentElement).toBe(holdRegions[0]?.parentElement);
      const chatLink = chatGroup?.querySelector("a");
      expect(chatLink?.querySelector(".truncate")?.textContent).toBe("Interrupted task");
      expect(chatLink?.textContent).toContain("(Builder)");
      expect(chatLink?.className).toContain("min-w-0");
      expect(chatLink?.className).toContain("max-w-full");
      expect(chatLink?.className).toContain("bg-rose-500/10");
      expect(chatLink?.className).not.toContain("bg-background/80");
      expect(chatLink?.className).toContain("focus-visible:ring-2");
      expect(chatLink?.className).toContain("focus-visible:ring-offset-1");

      const actions = holdBanner?.querySelector('[data-testid="vibe-queue-hold-actions"]');
      expect(actions).not.toBeNull();
      expect(actions?.className).toContain("min-w-0");
      expect(actions?.className).toContain("max-w-full");
      expect(actions?.className).not.toContain("shrink-0");

      expect(
        Array.from(container.querySelectorAll("button")).filter(
          (button) => button.textContent?.trim() === "Open blocker",
        ),
      ).toHaveLength(1);
      const releaseButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).filter((button) => button.textContent?.trim() === "Confirm stopped & release hold");
      expect(releaseButtons).toHaveLength(1);
      await act(async () => {
        releaseButtons[0]!.click();
      });
      expect(fixture.clearInterruptHold).toHaveBeenCalledTimes(1);

      // Pending interrupts without an active blocker item
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ items: [pausedItem] }),
        pendingInterrupts: true,
      });
      await render();

      const interruptOnlyBanner = container.querySelector('[data-testid="vibe-queue-hold-banner"]');
      expect(interruptOnlyBanner?.children).toHaveLength(1);
      expect(
        interruptOnlyBanner?.querySelector('[data-testid="vibe-queue-hold-actions"]'),
      ).toBeNull();
      expect(interruptOnlyBanner?.className).toContain("border-amber-500/35");
      expect(interruptOnlyBanner?.className).toContain("bg-amber-500/10");
      expect(interruptOnlyBanner?.className).not.toContain("border-rose-500/35");

      const interruptOnlyRegions = container.querySelectorAll(
        '[role="status"][aria-label="Queue hold"]',
      );
      expect(interruptOnlyRegions).toHaveLength(1);
      expect(interruptOnlyRegions[0]?.textContent).toContain("Queue held while chats stop");
      expect(interruptOnlyRegions[0]?.textContent).toContain(
        "Waiting for the interrupted chats to stop.",
      );
      expect(
        Array.from(container.querySelectorAll("button")).some(
          (button) => button.textContent?.trim() === "Open blocker",
        ),
      ).toBe(false);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("keeps the banner of an active deploy blocker amber and names it apart from a merge blocker", async () => {
    const recoveryBlocker: VibeItem = {
      ...makeItem("active-recovery", "working"),
      title: "Fix staging deploy",
      mergePriority: true,
      deployRecovery: {
        releaseId: "release-fixture" as VibeReleaseHistoryEntry["releaseId"],
        targetBranch: "release/stable",
        deployThreadId: "deploy-fixture" as ThreadId,
        failedAt: "2026-12-10T11:00:00.000Z",
        manual: false,
      },
    };
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [recoveryBlocker] }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const holdBanner = container.querySelector('[data-testid="vibe-queue-hold-banner"]');
      expect(holdBanner?.className).toContain("border-amber-500/35");
      expect(holdBanner?.className).toContain("bg-amber-500/10");
      expect(holdBanner?.className).not.toContain("border-rose-500/35");

      const holdRegions = container.querySelectorAll('[role="status"][aria-label="Queue hold"]');
      expect(holdRegions).toHaveLength(1);
      expect(holdRegions[0]?.textContent).toContain("Priority deploy blocker · Fix staging deploy");
      expect(holdRegions[0]?.textContent).not.toContain("Priority merge blocker");
      expect(holdRegions[0]?.textContent).toContain(
        "It is running now. New starts and merges wait until it finishes.",
      );
    } finally {
      await unmount();
      container.remove();
    }
  });

  const failedDeploy: NonNullable<VibeItem["deployRecovery"]> = {
    releaseId: "release-fixture" as VibeReleaseHistoryEntry["releaseId"],
    targetBranch: "release/stable",
    deployThreadId: null,
    failedAt: "2026-12-10T11:00:00.000Z",
    manual: false,
  };
  const sentBackMerge: NonNullable<VibeItem["mergeResolution"]> = {
    source: "release-kickback",
    targetBranch: "main",
    conflictFiles: ["src/auth.ts"],
    reviewedCommit: null,
    detail: null,
    since: "2026-12-10T11:00:00.000Z",
  };
  const cpuWait: NonNullable<VibeItem["resourceWait"]> = {
    resource: VibeHostResourceName.make("CPU"),
    position: NonNegativeInt.make(2),
    state: "waiting",
    amount: NonNegativeInt.make(35),
    unit: "percent",
    requestedAt: "2026-12-10T11:00:00.000Z",
    grantedAt: null,
  };
  const blockerTag = (container: HTMLElement, id: string) =>
    container.querySelector<HTMLElement>(`[data-testid="vibe-item-blocker-${id}"]`);

  describe("the tag on the ticket that holds the board", () => {
    const withBoard = async (
      items: ReadonlyArray<VibeItem>,
      run: (board: {
        readonly container: HTMLElement;
        readonly card: (id: string) => HTMLElement;
        readonly show: (items: ReadonlyArray<VibeItem>) => Promise<void>;
      }) => void | Promise<void>,
    ) => {
      const container = document.createElement("div");
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const show = async (next: ReadonlyArray<VibeItem>) => {
        fixture.boardResult = AsyncResult.success(makeSnapshot({ items: next }));
        await render();
      };
      try {
        await show(items);
        await run({
          container,
          show,
          card: (id) => {
            const card = document.getElementById(`vibe-item-card-${id}`)?.parentElement;
            if (!card) throw new Error(`No card on screen for ${id}.`);
            return card;
          },
        });
      } finally {
        await unmount();
        container.remove();
      }
    };

    it.each(
      VIBE_BOARD_HOLDING_STATUSES.flatMap((status) => [
        { status, label: "Merge blocker", hold: { mergeResolution: sentBackMerge } },
        { status, label: "Deploy blocker", hold: { deployRecovery: failedDeploy } },
      ]),
    )("reads $label while the ticket is $status", async ({ status, label, hold }) => {
      // No priority, type or tags: the tag alone has to bring up the row.
      const blocker: VibeItem = { ...makeItem("holder", status), mergePriority: true, ...hold };
      await withBoard([blocker, makeItem("other", "queued")], ({ container, card }) => {
        const tag = blockerTag(card("holder"), "holder")!;
        expect(tag.children[1]?.textContent).toBe(label);
        expect(tag.title).toBe(`${label}: other work on this board waits for this ticket`);
        expect(tag.textContent).toBe(tag.title);
        expect(tag.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
        expect(tag.parentElement?.children).toHaveLength(1);
        expect(container.querySelectorAll('[data-testid^="vibe-item-blocker-"]')).toHaveLength(1);
        expect(blockerTag(card("other"), "other")).toBeNull();
        // The banner uses the same words, and the old badge is gone.
        expect(container.querySelector('[aria-label="Queue hold"]')?.textContent).toContain(
          `Priority ${label.toLowerCase()} · Item holder`,
        );
        expect(container.textContent).not.toContain("Merge priority");
      });
    });

    it("stands first in its row, beside the wait for the CPU and the ticket's own priority", async () => {
      const waiting: VibeItem = {
        ...makeItem("holder", "waiting-resource"),
        mergePriority: true,
        resourceWait: cpuWait,
        priorityResourceAllocation: true,
        priority: "high",
        itemType: "bug",
        tags: ["ux" as VibeTag],
      };
      await withBoard([waiting], async ({ card, show }) => {
        const wait = () =>
          card("holder").querySelector('[data-testid="vibe-item-resource-wait-holder"]');
        expect(wait()?.textContent).toBe("Waiting on CPU 35% (position 2)");
        const row = blockerTag(card("holder"), "holder")!.parentElement!;
        expect(row.firstElementChild).toBe(blockerTag(card("holder"), "holder"));
        const labels = [...row.children].map((pill) => pill.textContent);
        expect(labels.slice(-3)).toEqual(["High", "Bug", "ux"]);

        // Merging keeps its own status too.
        await show([{ ...waiting, status: "merging", resourceWait: null }]);
        expect(blockerTag(card("holder"), "holder")).not.toBeNull();
        expect(card("holder").textContent).toContain("Merging…");
      });
    });

    const holder = { mergePriority: true, mergeResolution: sentBackMerge };
    it.each<{ name: string; status: VibeItem["status"]; fields: Partial<VibeItem> }>([
      { name: "an ordinary ticket", status: "queued", fields: {} },
      {
        name: "a ticket whose priority is Blocker",
        status: "queued",
        fields: { priority: "blocker" },
      },
      {
        name: "a merge held on purpose",
        status: "queued",
        fields: {
          ...holder,
          mergeAfter: {
            condition: { kind: "time", at: "2099-01-01T00:00:00.000Z" },
            mergeWhenMet: false,
            setBy: { kind: "owner" },
            setAt: "2026-12-10T10:00:00.000Z",
          },
        },
      },
      { name: "a ticket waiting for another merge", status: "waiting-merge", fields: holder },
      { name: "a staged ticket", status: "ready-to-release", fields: holder },
      { name: "a finished ticket", status: "done", fields: holder },
    ])("stays off $name", async ({ status, fields }) => {
      await withBoard([{ ...makeItem("plain", status), ...fields }], ({ container, card }) => {
        expect(card("plain").textContent).toContain("Item plain");
        expect(blockerTag(container, "plain")).toBeNull();
        expect(container.querySelector('[data-testid="vibe-queue-hold-banner"]')).toBeNull();
      });
    });

    it.each([
      { kind: "merge", hold: { mergeResolution: sentBackMerge } },
      { kind: "deploy", hold: { deployRecovery: failedDeploy } },
    ])("goes away when a $kind hold is vetoed or cancelled", async ({ hold }) => {
      const held: VibeItem = { ...makeItem("holder", "queued"), mergePriority: true, ...hold };
      const holdVetoedAt = "2026-12-10T11:30:00.000Z";
      const vetoed: VibeItem = {
        ...makeItem("holder", "queued"),
        ...("deployRecovery" in hold
          ? { deployRecovery: { ...failedDeploy, holdVetoedAt } }
          : { mergeResolution: { ...sentBackMerge, holdVetoedAt } }),
      };
      await withBoard([held], async ({ container, card, show }) => {
        const vetoBadge = () =>
          container.querySelector('[data-testid="vibe-item-hold-vetoed-holder"]')?.textContent;
        expect(blockerTag(card("holder"), "holder")).not.toBeNull();
        expect(vetoBadge()).toBeUndefined();
        await show([vetoed]);
        expect(blockerTag(card("holder"), "holder")).toBeNull();
        expect(vetoBadge()).toBe("Hold vetoed");
        await show([held]);
        expect(blockerTag(card("holder"), "holder")).not.toBeNull();
        // Cancel blocker leaves an ordinary ticket.
        await show([makeItem("holder", "queued")]);
        expect(blockerTag(card("holder"), "holder")).toBeNull();
        expect(vetoBadge()).toBeUndefined();
      });
    });

    defineTest.runIf(inBrowser)(
      "browser geometry wraps the blocker tag with its row, as tall as its neighbours, on phones and desktop",
      async () => {
        const { cdp, page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        const session = cdp() as unknown as {
          send: (method: string, params: unknown) => Promise<unknown>;
        };
        const hadDark = document.documentElement.classList.contains("dark");
        const row = {
          mergePriority: true,
          priorityResourceAllocation: true,
          priority: "high",
          itemType: "bug",
          tags: ["ux", "testing", "accessibility-review", "release"] as Array<VibeTag>,
        } as const;
        const merge: VibeItem = {
          ...makeItem("geo-merge", "waiting-resource"),
          ...row,
          title: "Keep the saved filters when the report is opened again from a shared link",
          resourceWait: cpuWait,
        };
        const deploy: VibeItem = {
          ...makeItem("geo-deploy", "working"),
          ...row,
          title: "Repair the failed staging deploy",
          deployRecovery: failedDeploy,
          requiredResources: [
            { resource: VibeHostResourceName.make("CPU"), amount: 35, unit: "percent" },
          ] as unknown as NonNullable<VibeItem["requiredResources"]>,
        };
        fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [merge, deploy] }));
        const container = document.createElement("div");
        container.style.height = "100dvh";
        document.body.append(container);
        const board = renderBoard(container);
        try {
          for (const width of [320, 375, 430, 1280]) {
            const phone = width < 768;
            await session.send("Emulation.setTouchEmulationEnabled", { enabled: phone });
            await act(async () => page.viewport(width, 900));
            await board.render();
            expect(matchMedia("(pointer: coarse)").matches).toBe(phone);
            if (phone) {
              const lane = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
                (tab) => tab.textContent?.startsWith("In progress"),
              )!;
              await act(async () => lane.click());
            }
            for (const dark of [false, true]) {
              document.documentElement.classList.toggle("dark", dark);
              await settle(50);
              for (const id of ["geo-merge", "geo-deploy"]) {
                const card = document
                  .getElementById(`vibe-item-card-${id}`)!
                  .parentElement!.getBoundingClientRect();
                const tag = blockerTag(container, id)!;
                const pills = [...tag.parentElement!.children]
                  .map((pill) => ({ pill, box: pill.getBoundingClientRect() }))
                  .filter(({ box }) => box.width > 0);
                const at = `${id} at ${width}px, ${dark ? "dark" : "light"}`;
                expect(pills.length, at).toBeGreaterThanOrEqual(6);
                expect(pills[0]!.pill, at).toBe(tag);
                expect(pills[0]!.box.height, at).toBe(18);
                for (const [index, { pill, box }] of pills.entries()) {
                  expect(box.height, at).toBeCloseTo(pills[0]!.box.height, 1);
                  expect(getComputedStyle(pill).fontSize, at).toBe(getComputedStyle(tag).fontSize);
                  expect(box.left, at).toBeGreaterThanOrEqual(card.left);
                  expect(box.right, at).toBeLessThanOrEqual(card.right);
                  // Each pill follows on the same line, or starts the next one at the left edge.
                  const previous = pills[index - 1]?.box;
                  if (!previous) continue;
                  if (Math.abs(box.top - previous.top) < 1) {
                    expect(box.left - previous.right, at).toBeCloseTo(4, 1);
                  } else {
                    expect(box.left, at).toBeCloseTo(pills[0]!.box.left, 1);
                    expect(box.top - previous.bottom, at).toBeCloseTo(4, 1);
                  }
                }
                const label = tag.children[1] as HTMLElement;
                expect(label.getBoundingClientRect().right, at).toBeLessThan(pills[0]!.box.right);
                expect(tag.scrollWidth, at).toBeLessThanOrEqual(tag.clientWidth);
              }
              expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
              if (import.meta.env.VITE_CAPTURE_BLOCKER_SHOTS === "1") {
                await page.screenshot({
                  path: `../../../../../.solla-cache/blocker-tag/card-${width}-${dark ? "dark" : "light"}.png`,
                });
              }
            }
          }
        } finally {
          await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
          document.documentElement.classList.toggle("dark", hadDark);
          await board.unmount();
          container.remove();
        }
      },
    );
  });

  it("says what carries on beside a stopped recovery, and Escalate reuses the slot it kept", async () => {
    const recovery: VibeItem = {
      ...makeItem("stopped-recovery", "needs-you"),
      title: "Fix staging deploy",
      mergePriority: true,
      attention: { kind: "turn-failed", message: "Provider error", at: "2026-12-10T11:30:00.000Z" },
      deployRecovery: {
        releaseId: "release-fixture" as VibeReleaseHistoryEntry["releaseId"],
        targetBranch: "release/stable",
        deployThreadId: null,
        failedAt: "2026-12-10T11:00:00.000Z",
        manual: false,
      },
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    const escalate = async () => {
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="vibe-queue-hold-actions"] [data-testid="vibe-hold-escalate-stopped-recovery"]',
          )!
          .click(),
      );
      return document.querySelector('[role="dialog"]')?.textContent;
    };
    try {
      // Two slots: one running item, and the one the stopped recovery kept.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ usesWorktrees: true, items: [recovery, makeItem("building", "working")] }),
      );
      await render();
      expect(
        container.querySelector('[role="status"][aria-label="Queue hold"]')?.textContent,
      ).toContain("1 running item carries on; new starts and merges wait until it finishes.");
      const freeSlot = await escalate();
      expect(freeSlot).toContain("Running items carry on");
      expect(freeSlot).not.toContain("All agent slots are busy");

      // Two other items running fill both slots, so one has to be picked.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          usesWorktrees: true,
          items: [recovery, makeItem("building", "working"), makeItem("in-review", "reviewing")],
        }),
      );
      await render();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        "All agent slots are busy",
      );
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("offers Escalate, Veto hold and Cancel blocker on a queued deploy-recovery hold, and marks a vetoed card", async () => {
    const recovery = {
      releaseId: "release-fixture" as VibeReleaseHistoryEntry["releaseId"],
      targetBranch: "release/stable",
      deployThreadId: null,
      failedAt: "2026-12-10T11:00:00.000Z",
      manual: false,
    };
    const queuedHold: VibeItem = {
      ...makeItem("queued-recovery", "queued"),
      title: "Fix staging deploy",
      mergePriority: true,
      deployRecovery: recovery,
    };
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [queuedHold] }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const actions = container.querySelector(
        '[data-testid="vibe-queue-hold-banner"] [data-testid="vibe-queue-hold-actions"]',
      );
      expect(
        Array.from(actions?.querySelectorAll("button") ?? []).map((b) => b.textContent?.trim()),
      ).toEqual(["Open blocker", "Escalate", "Veto hold", "Cancel blocker"]);
      expect(
        container.querySelector('[data-testid="vibe-item-hold-vetoed-queued-recovery"]'),
      ).toBeNull();

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [
            {
              ...queuedHold,
              mergePriority: false,
              deployRecovery: { ...recovery, holdVetoedAt: "2026-12-10T11:30:00.000Z" },
            },
          ],
        }),
      );
      await render();
      expect(container.querySelector('[data-testid="vibe-queue-hold-banner"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="vibe-item-hold-vetoed-queued-recovery"]')
          ?.textContent,
      ).toBe("Hold vetoed");
      const start = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Start Fix staging deploy"]',
      );
      expect(start?.disabled).toBe(true);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest(
    "displays compact carried-release provenance on deploy-recovery cards and omits it for legacy/standalone cards",
    async () => {
      const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
      if (page) await import("../../index.css");
      const message =
        "Deploy failed due to host or environment configuration. Check the available space, local dependencies and permissions before retrying this release.";
      const recoveryWithCarried: VibeItem = {
        ...makeItem("recovery-carried", "needs-you"),
        title: "Fix staging deploy",
        attention: { kind: "turn-failed", message, at: "2026-12-18T12:06:00.000Z" as IsoDateTime },
        mergePriority: true,
        deployRecovery: {
          releaseId: "rel-1136" as VibeReleaseHistoryEntry["releaseId"],
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-18T12:05:00.000Z",
          manual: false,
          carriedReleases: [
            {
              releaseId: "rel-1133" as VibeReleaseHistoryEntry["releaseId"],
              label: "v0.1.1133",
              releaseVersion: "v0.1.1133",
            },
            {
              releaseId: "rel-1134" as VibeReleaseHistoryEntry["releaseId"],
              label: "v0.1.1134",
              releaseVersion: "v0.1.1134",
            },
            {
              releaseId: "rel-1135" as VibeReleaseHistoryEntry["releaseId"],
              label: "v0.1.1135",
              releaseVersion: "v0.1.1135",
            },
          ],
          earliestUncertifiedRelease: {
            releaseId: "rel-1133" as VibeReleaseHistoryEntry["releaseId"],
            label: "v0.1.1133",
            releaseVersion: "v0.1.1133",
          },
          earliestFailedRelease: {
            releaseId: "rel-1134" as VibeReleaseHistoryEntry["releaseId"],
            label: "v0.1.1134",
            releaseVersion: "v0.1.1134",
          },
        },
      };
      const standaloneRecovery: VibeItem = {
        ...makeItem("recovery-standalone", "queued"),
        title: "Standalone recovery",
        mergePriority: false,
        deployRecovery: {
          releaseId: "rel-1130" as VibeReleaseHistoryEntry["releaseId"],
          targetBranch: "main",
          deployThreadId: null,
          failedAt: "2026-12-18T11:00:00.000Z",
          manual: false,
        },
      };
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [recoveryWithCarried, standaloneRecovery],
          recentReleases: [
            {
              releaseId: "rel-1136" as VibeReleaseHistoryEntry["releaseId"],
              projectId: PROJECT_ID,
              baseBranch: "main",
              workspaceRoot: null,
              releaseVersion: "v0.1.1136",
              status: "shipped",
              autoApproved: true,
              itemIds: [],
              itemTitles: ["Item"],
              landedCommits: ["abcdef1234567890"],
              createdAt: "2026-12-18T12:00:00.000Z",
              shippedAt: "2026-12-18T12:01:00.000Z",
              deployStatus: "failed",
              deployThreadId: null,
              deploySummary: null,
              deployError: "Failed",
              deployStartedAt: null,
              deployCompletedAt: null,
              deployFailureAcknowledgedAt: null,
            },
          ],
        }),
      );

      const container = document.createElement("div");
      const hadNoTransitions = document.documentElement.classList.contains("no-transitions");
      const wasDark = document.documentElement.classList.contains("dark");
      if (page) {
        document.documentElement.classList.add("no-transitions");
        await page.viewport(1280, 800);
        container.style.height = "100dvh";
      }
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      try {
        await render();
        const blocks = container.querySelectorAll('[data-slot="vibe-card-carried-provenance"]');
        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.textContent).toContain("v0.1.1136");
        expect(blocks[0]?.textContent).toContain("Carries 3 uncertified (v0.1.1133 → v0.1.1135)");
        expect(blocks[0]?.textContent).toContain("Earliest: v0.1.1133");
        expect(blocks[0]?.textContent).toContain("Earliest failed: v0.1.1134");
        if (page) {
          for (const width of [1280, 320]) {
            await act(async () => page.viewport(width, 800));
            if (width === 320) {
              const tab = Array.from(
                container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
              ).find((el) => el.firstElementChild?.textContent === "Needs you")!;
              await act(async () => tab.click());
            }
            const panel = container.querySelector<HTMLElement>(
              '[data-slot="vibe-card-carried-provenance"]',
            )!;
            const warning = panel.nextElementSibling!;
            const body = warning.querySelector("span")!;
            expect(body.textContent).toBe(
              "Something on the computer stopped the deploy, so fix that and retry it in Merge History.",
            );
            expect(warning.querySelector("svg")).not.toBeNull();
            expect(body.scrollHeight).toBeLessThanOrEqual(body.clientHeight + 1);
            panel.scrollIntoView({ block: "center", inline: "center" });
            for (const theme of ["light", "dark"]) {
              document.documentElement.classList.toggle("dark", theme === "dark");
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              );
              if (import.meta.env.VITE_CAPTURE_WARNINGS === "after")
                await page.screenshot({
                  path: `../../../../../.solla-cache/warnings/after-${theme}-${width}.png`,
                });
              const style = getComputedStyle(body);
              expect(style.fontSize).toBe("11px");
              for (const line of panel.querySelectorAll("span")) {
                expect(getComputedStyle(line).fontSize).toBe(style.fontSize);
                expect(getComputedStyle(line).color).toBe(style.color);
              }
              for (const block of [panel, warning]) {
                expect(block.clientWidth).toBeGreaterThan(0);
                expect(block.scrollWidth).toBeLessThanOrEqual(block.clientWidth + 1);
              }
            }
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", wasDark);
        document.documentElement.classList.toggle("no-transitions", hadNoTransitions);
        await unmount();
        container.remove();
      }
    },
  );

  defineTest(
    "remembers worktree retention across creation modes and can restore the settings default",
    async () => {
      if (inBrowser) {
        const { page } = await import("vite-plus/test/browser");
        await page.viewport(1280, 860);
        await import("../../index.css");
      }
      const base = makeSnapshot({ usesWorktrees: true });
      fixture.boardResult = AsyncResult.success({
        ...base,
        board: { ...base.board, keepWorktreeDefault: true },
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      const clickButton = async (label: string) => {
        const button = Array.from(document.querySelectorAll("button")).find(
          (el) => el.textContent?.trim() === label,
        );
        expect(button, label).toBeTruthy();
        await act(async () => button!.click());
      };
      const toggle = () =>
        document.querySelector<HTMLElement>('[role="switch"][aria-label="Keep worktree"]')!;
      try {
        await render();
        await clickButton("New item");
        expect(toggle().getAttribute("aria-checked")).toBe("true");
        await clickButton("Use Settings default");
        expect(fixture.updateBoard).toHaveBeenCalledWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, keepWorktreeDefault: null },
        });
        fixture.boardResult = AsyncResult.success(base);
        await render();
        expect(toggle().getAttribute("aria-checked")).toBe("false");
        await act(async () => toggle().click());
        await clickButton("Manual");
        expect(toggle().getAttribute("aria-checked")).toBe("true");
        const input = document.querySelector<HTMLInputElement>("#vibe-new-title")!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            input,
            "Check layout",
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await clickButton("Add to queue");
        expect(fixture.createItem).toHaveBeenCalledWith({
          environmentId: ENV_ID,
          input: expect.objectContaining({ projectId: PROJECT_ID, keepWorktree: true }),
        });
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  it("prefers Builder model over Advisor model for Auto intake and omits Max review rounds controls", async () => {
    configureIntakeProvider();
    const builderSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-builder",
    };
    const advisorSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-advisor-heavy",
    };
    const baseSnapshot = makeSnapshot({ items: [], usesWorktrees: true });
    fixture.boardResult = AsyncResult.success({
      ...baseSnapshot,
      board: {
        ...baseSnapshot.board,
        maxReviewRounds: 4,
        modelSelection: builderSelection,
        advisorModelSelection: advisorSelection,
      },
    });
    window.localStorage?.clear?.();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      // Neither the desktop header nor the expanded mobile settings drawer renders Max review rounds controls.
      expect(container.querySelectorAll('[aria-label="Max review rounds"]').length).toBe(0);
      expect(container.textContent).not.toContain("Max 4 rounds");
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });
      expect(container.querySelectorAll('[aria-label="Max review rounds"]').length).toBe(0);
      expect(container.textContent).not.toContain("Max 4 rounds");

      // Open the Auto intake dialog and submit a request -> must send Builder model, not Advisor model.
      const newRequestButton = Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("New item"),
      );
      expect(newRequestButton).toBeTruthy();
      await act(async () => {
        newRequestButton!.click();
      });
      await act(async () =>
        document.querySelector<HTMLElement>('[role="switch"][aria-label="Keep worktree"]')!.click(),
      );
      const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt");
      expect(autoTextarea).toBeTruthy();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(autoTextarea, "Tighten header padding");
        autoTextarea!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const submitButton = Array.from(document.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Auto-route"),
      );
      expect(submitButton).toBeTruthy();
      await act(async () => {
        submitButton!.click();
      });
      await vi.waitFor(() => {
        expect(fixture.autoIntake).toHaveBeenCalledTimes(1);
      });
      const sentPayload = fixture.autoIntake.mock.calls[0]?.[0] as {
        readonly input?: { readonly modelSelection?: ModelSelection };
      };
      expect(sentPayload?.input).toMatchObject({ keepWorktree: true });
      expect(sentPayload?.input?.modelSelection?.model).toBe("gpt-builder");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("defaults worktree release approval toggle to Auto-merge and uses consistent Auto-merge / Manual release labels on header and Done column", async () => {
    fixture.boardResult = AsyncResult.success(makeSnapshot({ usesWorktrees: true }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();

      // Desktop board header Merge button shows Auto-merge (not bare Auto) when auto-merge is active.
      const desktopReleaseButton = [
        ...container.querySelectorAll<HTMLButtonElement>("header button"),
      ].find((button) => button.textContent?.includes("Merge"));
      expect(desktopReleaseButton?.textContent).toContain("Auto-merge");

      const toggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic merge"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute("aria-checked")).toBe("true");
      expect(toggle?.textContent).toContain("Auto-merge");

      await act(async () => {
        toggle?.click();
      });

      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          releaseApproval: "manual",
        },
      });

      // Manual release state uses consistent "Manual release" wording (not bare "Manual").
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ usesWorktrees: true, releaseApproval: "manual" }),
      );
      await render();
      const manualToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic merge"]',
      );
      expect(manualToggle?.getAttribute("aria-checked")).toBe("false");
      expect(manualToggle?.textContent).toContain("Manual merge");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("matches Queue lane Auto-dequeue/Manual dequeue and Done lane Auto-deploy/Manual deploy toggles to Auto-merge/Manual release styling and icons across desktop header and mobile controls", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        usesWorktrees: true,
        autoDequeue: true,
        releaseApproval: "auto",
        deployMode: "auto",
      }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    const getQueueHeaderToggle = () =>
      [
        ...container.querySelectorAll<HTMLButtonElement>(
          'button[role="switch"][aria-label="Toggle automatic dequeue"]',
        ),
      ].find((button) => button.closest("#vibe-board-mobile-menu") === null);

    try {
      await render();

      // Auto state: Queue Auto-dequeue and Done Auto-deploy toggles match Done Auto-merge classes and icon.
      const queueAutoToggle = getQueueHeaderToggle();
      const doneAutoToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic merge"]',
      );
      const deployAutoToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic deploy"]',
      );
      expect(queueAutoToggle).not.toBeNull();
      expect(queueAutoToggle).toBeDefined();
      expect(doneAutoToggle).not.toBeNull();
      expect(deployAutoToggle).not.toBeNull();
      expect(queueAutoToggle?.getAttribute("aria-checked")).toBe("true");
      expect(queueAutoToggle?.textContent).toBe("Auto-dequeue");
      expect(queueAutoToggle?.className).toBe(doneAutoToggle?.className);
      expect(deployAutoToggle?.getAttribute("aria-checked")).toBe("true");
      expect(deployAutoToggle?.textContent).toBe("Auto-deploy");
      expect(deployAutoToggle?.className).toBe(doneAutoToggle?.className);
      expect(queueAutoToggle?.className).toContain("h-5");
      expect(queueAutoToggle?.className).toContain("gap-1");
      expect(queueAutoToggle?.className).toContain("rounded-full");
      expect(queueAutoToggle?.className).toContain("whitespace-nowrap");
      expect(queueAutoToggle?.className).not.toContain("min-h-11");
      expect(queueAutoToggle?.className).not.toContain("h-11");

      const queueAutoIcon = queueAutoToggle?.querySelector("svg");
      const doneAutoIcon = doneAutoToggle?.querySelector("svg");
      const deployAutoIcon = deployAutoToggle?.querySelector("svg");
      expect(queueAutoIcon).not.toBeNull();
      expect(doneAutoIcon).not.toBeNull();
      expect(deployAutoIcon).not.toBeNull();
      expect(queueAutoIcon?.getAttribute("aria-hidden")).toBe("true");
      expect(queueAutoIcon?.getAttribute("class")).toContain("size-2.5");
      expect(queueAutoIcon?.getAttribute("class")).toContain("shrink-0");
      expect(queueAutoIcon?.innerHTML).toBe(doneAutoIcon?.innerHTML);
      expect(deployAutoIcon?.getAttribute("aria-hidden")).toBe("true");
      expect(deployAutoIcon?.getAttribute("class")).toContain("size-2.5");
      expect(deployAutoIcon?.getAttribute("class")).toContain("shrink-0");
      expect(deployAutoIcon?.innerHTML).toBe(doneAutoIcon?.innerHTML);

      await act(async () => {
        queueAutoToggle?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, autoDequeue: false },
      });

      // Open mobile three-dots menu and Models settings drawer in Auto state.
      // Auto-dequeue lives once inside the mobile menu (never duplicated in the models drawer).
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-menu-toggle"]')
          ?.click();
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });

      const mobileMenuAutoSwitch = document.querySelector<HTMLButtonElement>(
        '#vibe-board-mobile-menu button[role="switch"][aria-label="Toggle automatic dequeue"]',
      );
      expect(mobileMenuAutoSwitch).not.toBeNull();
      expect(mobileMenuAutoSwitch?.getAttribute("aria-checked")).toBe("true");
      expect(mobileMenuAutoSwitch?.className).not.toContain("min-h-11");
      const mobileMenuAutoPill =
        mobileMenuAutoSwitch?.querySelector<HTMLSpanElement>("span.rounded-full");
      expect(mobileMenuAutoPill?.textContent).toBe("Auto-dequeue");
      expect(mobileMenuAutoPill?.className).toContain("h-5");
      expect(mobileMenuAutoPill?.className).toContain("gap-1");
      expect(mobileMenuAutoPill?.className).toContain("border-emerald-500/35");
      expect(mobileMenuAutoPill?.className).toContain("bg-emerald-500/12");
      expect(mobileMenuAutoPill?.className).not.toContain("amber-");
      expect(mobileMenuAutoPill?.querySelector("svg")?.innerHTML).toBe(doneAutoIcon?.innerHTML);
      expect(
        container.querySelector('#vibe-board-model-settings button[role="switch"]'),
      ).toBeNull();

      // Manual state: Queue Manual dequeue and Done Manual deploy match Manual release neutral chrome & PlayIcon.
      fixture.updateBoard.mockClear();
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          usesWorktrees: true,
          autoDequeue: false,
          releaseApproval: "manual",
          deployMode: "manual",
        }),
      );
      await render();

      const queueManualToggle = getQueueHeaderToggle();
      const doneManualToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic merge"]',
      );
      const deployManualToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic deploy"]',
      );
      expect(queueManualToggle).toBeDefined();
      expect(doneManualToggle).not.toBeNull();
      expect(deployManualToggle).not.toBeNull();
      expect(queueManualToggle?.getAttribute("aria-checked")).toBe("false");
      expect(queueManualToggle?.textContent).toBe("Manual dequeue");
      expect(queueManualToggle?.className).toBe(doneManualToggle?.className);
      expect(deployManualToggle?.getAttribute("aria-checked")).toBe("false");
      expect(deployManualToggle?.textContent).toBe("Manual deploy");
      expect(deployManualToggle?.className).toBe(doneManualToggle?.className);
      expect(queueManualToggle?.className).toContain("border-border/80");
      expect(queueManualToggle?.className).toContain("bg-background/70");
      expect(queueManualToggle?.className).toContain("text-muted-foreground");
      expect(queueManualToggle?.className).not.toContain("amber-");

      const queueManualIcon = queueManualToggle?.querySelector("svg");
      const doneManualIcon = doneManualToggle?.querySelector("svg");
      const deployManualIcon = deployManualToggle?.querySelector("svg");
      expect(queueManualIcon).not.toBeNull();
      expect(doneManualIcon).not.toBeNull();
      expect(deployManualIcon).not.toBeNull();
      expect(queueManualIcon?.getAttribute("aria-hidden")).toBe("true");
      expect(queueManualIcon?.getAttribute("class")).toContain("size-2.5");
      expect(queueManualIcon?.getAttribute("class")).toContain("shrink-0");
      expect(queueManualIcon?.innerHTML).toBe(doneManualIcon?.innerHTML);
      expect(queueManualIcon?.innerHTML).not.toBe(doneAutoIcon?.innerHTML);
      expect(deployManualIcon?.innerHTML).toBe(doneManualIcon?.innerHTML);

      await act(async () => {
        queueManualToggle?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, autoDequeue: true },
      });

      await act(async () => {
        const menuToggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-mobile-menu-toggle"]',
        );
        if (menuToggle?.getAttribute("aria-expanded") !== "true") {
          menuToggle?.click();
        }
      });

      const mobileMenuManualSwitch = document.querySelector<HTMLButtonElement>(
        '#vibe-board-mobile-menu button[role="switch"][aria-label="Toggle automatic dequeue"]',
      );
      expect(mobileMenuManualSwitch?.getAttribute("aria-checked")).toBe("false");
      const mobileMenuManualPill =
        mobileMenuManualSwitch?.querySelector<HTMLSpanElement>("span.rounded-full");
      expect(mobileMenuManualPill?.textContent).toBe("Manual dequeue");
      expect(mobileMenuManualPill?.className).toContain("border-border/80");
      expect(mobileMenuManualPill?.className).toContain("bg-background/70");
      expect(mobileMenuManualPill?.className).toContain("text-muted-foreground");
      expect(mobileMenuManualPill?.className).not.toContain("amber-");
      expect(mobileMenuManualPill?.querySelector("svg")?.innerHTML).toBe(doneManualIcon?.innerHTML);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("toggles Done column Auto-deploy chip via updateBoard, handles workspace mismatch, failure toast, and non-worktree hiding", async () => {
    const repoRoot = "/Users/me/acme";
    const otherDeployRoot = "/Users/me/acme-deploy";
    fixture.updateBoard.mockClear();
    const toastSpy = vi.spyOn(toastManager, "add");

    let resolveToggle!: (value: { _tag: "Success"; value: VibeBoardSnapshot }) => void;
    const manualSnapshot = makeSnapshot({
      usesWorktrees: true,
      deployMode: "manual",
      deployWorkflowFiles: ["scripts/deploy.sh"],
      repositoryRoot: repoRoot,
      workspaceRoot: repoRoot,
      deployWorkspaceRoot: repoRoot,
    });
    const autoSnapshot = makeSnapshot({
      usesWorktrees: true,
      deployMode: "auto",
      deployWorkflowFiles: ["scripts/deploy.sh"],
      repositoryRoot: repoRoot,
      workspaceRoot: repoRoot,
      deployWorkspaceRoot: repoRoot,
    });
    fixture.boardResult = AsyncResult.success(manualSnapshot);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();
      const deployToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic deploy"]',
      );
      expect(deployToggle).not.toBeNull();
      expect(deployToggle?.getAttribute("aria-checked")).toBe("false");
      expect(deployToggle?.textContent).toBe("Manual deploy");
      expect(deployToggle?.disabled).toBe(false);

      // Clicking while in flight guards against double submits and forwards expectedWorkspaceRoot.
      fixture.updateBoard.mockImplementationOnce(
        () =>
          new Promise<{ _tag: "Success"; value: VibeBoardSnapshot }>((resolve) => {
            resolveToggle = resolve;
          }),
      );
      await act(async () => {
        deployToggle?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledTimes(1);
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployMode: "auto",
          expectedWorkspaceRoot: repoRoot,
        },
      });
      expect(deployToggle?.disabled).toBe(true);
      await act(async () => {
        deployToggle?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveToggle({ _tag: "Success", value: autoSnapshot });
      });

      // Switch to auto snapshot and toggle back to manual.
      fixture.updateBoard.mockClear();
      fixture.updateBoard.mockResolvedValueOnce({ _tag: "Success", value: manualSnapshot });
      fixture.boardResult = AsyncResult.success(autoSnapshot);
      await render();

      const autoToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic deploy"]',
      );
      expect(autoToggle?.getAttribute("aria-checked")).toBe("true");
      expect(autoToggle?.textContent).toBe("Auto-deploy");
      await act(async () => {
        autoToggle?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployMode: "manual",
          expectedWorkspaceRoot: repoRoot,
        },
      });

      // Failed update surfaces an error toast instead of failing silently.
      fixture.updateBoard.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("Deploy directory changed")),
      });
      await act(async () => {
        autoToggle?.click();
      });
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Could not update deploy mode",
          description: "Deploy directory changed",
        }),
      );

      // Deploy directory mismatch: Manual deploy is disabled with explanatory title; Auto-deploy shows inactive amber state and can still be turned off.
      fixture.updateBoard.mockClear();
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          usesWorktrees: true,
          deployMode: "manual",
          repositoryRoot: repoRoot,
          workspaceRoot: repoRoot,
          deployWorkspaceRoot: otherDeployRoot,
        }),
      );
      await render();
      const mismatchManualToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic deploy"]',
      );
      expect(mismatchManualToggle?.disabled).toBe(true);
      expect(mismatchManualToggle?.getAttribute("title")).toContain(
        "deployment directory matches the Merge repository",
      );
      await act(async () => {
        mismatchManualToggle?.click();
      });
      expect(fixture.updateBoard).not.toHaveBeenCalled();

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          usesWorktrees: true,
          deployMode: "auto",
          repositoryRoot: repoRoot,
          workspaceRoot: repoRoot,
          deployWorkspaceRoot: otherDeployRoot,
        }),
      );
      await render();
      const mismatchAutoToggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Toggle automatic deploy"]',
      );
      expect(mismatchAutoToggle?.disabled).toBe(false);
      expect(mismatchAutoToggle?.className).toContain("amber-");
      fixture.updateBoard.mockResolvedValueOnce({ _tag: "Success", value: manualSnapshot });
      await act(async () => {
        mismatchAutoToggle?.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployMode: "manual",
          expectedWorkspaceRoot: otherDeployRoot,
        },
      });

      // Non-worktree board hides Done merge/deploy controls cleanly.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ usesWorktrees: false, deployMode: "manual" }),
      );
      await render();
      expect(
        container.querySelector('button[role="switch"][aria-label="Toggle automatic deploy"]'),
      ).toBeNull();
    } finally {
      toastSpy.mockRestore();
      await unmount();
      container.remove();
    }
  });

  it("places the Deploy role tile inside the responsive role grid alongside the other four roles", async () => {
    for (const usesWorktrees of [true, false]) {
      fixture.boardResult = AsyncResult.success(makeSnapshot({ usesWorktrees }));
      const container = document.createElement("div");
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);

      try {
        await render();
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
            ?.click();
        });

        const grid = container.querySelector<HTMLElement>('[data-slot="vibe-role-model-grid"]');
        expect(grid).not.toBeNull();
        expect(grid?.className).toContain("grid-cols-1");
        expect(grid?.className).toContain("md:grid-cols-2");
        expect(grid?.className).toContain("xl:grid-cols-4");

        const cards = [
          ...container.querySelectorAll<HTMLElement>('[data-slot="vibe-role-model-card"]'),
        ];
        expect(cards.map((card) => card.getAttribute("data-role"))).toEqual([
          "builder",
          "advisor",
          "reviewer",
          "release",
          "deploy",
        ]);
        for (const card of cards) {
          expect(card.parentElement).toBe(grid);
        }
      } finally {
        await unmount();
        container.remove();
      }
    }
  });

  it("shows a role subtitle tooltip on focus only when the subtitle is truncated and closes it when it fits", async () => {
    expect(isRoleSubtitleTruncated({ scrollWidth: 260, clientWidth: 140 })).toBe(true);
    expect(isRoleSubtitleTruncated({ scrollWidth: 140, clientWidth: 140 })).toBe(false);
    expect(isRoleSubtitleTruncated({ scrollWidth: 120, clientWidth: 180 })).toBe(false);
    expect(isRoleSubtitleTruncated(null)).toBe(false);

    fixture.boardResult = AsyncResult.success(makeSnapshot({ usesWorktrees: true }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')
          ?.click();
      });

      const advisorSubtitle = container.querySelector<HTMLParagraphElement>(
        '[data-role="advisor"] [data-slot="vibe-role-model-subtitle"]',
      )!;
      const builderSubtitle = container.querySelector<HTMLParagraphElement>(
        '[data-role="builder"] [data-slot="vibe-role-model-subtitle"]',
      )!;
      expect(advisorSubtitle).not.toBeNull();
      expect(builderSubtitle).not.toBeNull();
      expect(advisorSubtitle.className).toContain("md:truncate");
      expect(advisorSubtitle.className).toContain("max-md:wrap-anywhere");

      // Fits without truncation: no tab stop and no tooltip when hovered/focused.
      Object.defineProperty(builderSubtitle, "scrollWidth", { configurable: true, value: 120 });
      Object.defineProperty(builderSubtitle, "clientWidth", { configurable: true, value: 180 });
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(builderSubtitle.hasAttribute("tabindex")).toBe(false);
      await act(async () => {
        builderSubtitle.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
        builderSubtitle.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      });
      expect(document.querySelector('[role="tooltip"]:not([data-closed])')).toBeNull();

      // Truncated subtitle: becomes keyboard focusable and displays full description in tooltip.
      Object.defineProperty(advisorSubtitle, "scrollWidth", { configurable: true, value: 260 });
      Object.defineProperty(advisorSubtitle, "clientWidth", { configurable: true, value: 140 });
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(advisorSubtitle.getAttribute("tabindex")).toBe("0");

      const originalMatches = advisorSubtitle.matches.bind(advisorSubtitle);
      vi.spyOn(advisorSubtitle, "matches").mockImplementation(
        (selector) => selector === ":focus-visible" || originalMatches(selector),
      );
      await act(async () => {
        advisorSubtitle.focus();
      });
      expect(document.querySelector('[role="tooltip"]:not([data-closed])')?.textContent).toBe(
        "Guides Builder on start & when grades stall",
      );

      // Once layout widens so the subtitle fits again, tooltip closes and tabIndex clears.
      Object.defineProperty(advisorSubtitle, "scrollWidth", { configurable: true, value: 140 });
      Object.defineProperty(advisorSubtitle, "clientWidth", { configurable: true, value: 140 });
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(document.querySelector('[role="tooltip"]:not([data-closed])')).toBeNull();
      expect(advisorSubtitle.hasAttribute("tabindex")).toBe(false);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "keeps the Deploy tile column-sized across desktop and tablet viewports and shows hover tooltips only for truncated subtitles",
    async () => {
      fixture.boardResult = AsyncResult.success(makeSnapshot({ usesWorktrees: true }));
      const { page, userEvent } = await import("vite-plus/test/browser");
      await page.viewport(1280, 800);
      await import("../../index.css");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      try {
        await render();
        await act(async () => page.getByTestId("vibe-board-models-toggle").click());

        const grid = container.querySelector<HTMLElement>('[data-slot="vibe-role-model-grid"]')!;
        const cardByRole = (role: string) =>
          container.querySelector<HTMLElement>(
            `[data-slot="vibe-role-model-card"][data-role="${role}"]`,
          )!;

        const builderRect = cardByRole("builder").getBoundingClientRect();
        const deployRect = cardByRole("deploy").getBoundingClientRect();
        const gridRect = grid.getBoundingClientRect();
        expect(Math.abs(deployRect.width - builderRect.width)).toBeLessThanOrEqual(1);
        expect(deployRect.width).toBeLessThan(gridRect.width / 2);

        // Constrain the board width (as when the app sidebar is open) so 4-column tiles
        // truncate long subtitles with ellipsis while wide viewports let them fit.
        const releaseSubtitle = container.querySelector<HTMLParagraphElement>(
          '[data-role="release"] [data-slot="vibe-role-model-subtitle"]',
        )!;
        const deploySubtitle = container.querySelector<HTMLParagraphElement>(
          '[data-role="deploy"] [data-slot="vibe-role-model-subtitle"]',
        )!;
        container.style.width = "920px";
        await vi.waitFor(() => {
          expect(releaseSubtitle.scrollWidth).toBeGreaterThan(releaseSubtitle.clientWidth);
          expect(releaseSubtitle.getAttribute("tabindex")).toBe("0");
        });

        const releaseTooltip = page.getByRole("tooltip", {
          name: "Audits final merges, conflicts & version tags",
        });

        // Hovering a truncated subtitle displays the full description in a tooltip.
        await act(async () => userEvent.hover(releaseSubtitle));
        await expect.element(releaseTooltip).toBeVisible();
        await act(async () => userEvent.unhover(releaseSubtitle));
        await expect.element(releaseTooltip).not.toBeInTheDocument();

        // Focusing a truncated subtitle via keyboard navigation also displays the tooltip.
        const reviewerButtons = [
          ...cardByRole("reviewer").querySelectorAll<HTMLElement>("button, [tabindex='0']"),
        ];
        const lastReviewerFocusable = reviewerButtons.at(-1)!;
        await act(async () => {
          lastReviewerFocusable.focus();
        });
        await act(async () => userEvent.tab());
        await expect.element(releaseSubtitle).toHaveFocus();
        await expect.element(releaseTooltip).toBeVisible();
        await act(async () => userEvent.keyboard("{Escape}"));
        await expect.element(releaseTooltip).not.toBeInTheDocument();

        // At wide desktop width where subtitles fit without truncation, hovering opens no tooltip.
        container.style.width = "1600px";
        await page.viewport(1600, 800);
        await vi.waitFor(() => {
          expect(deploySubtitle.scrollWidth).toBeLessThanOrEqual(deploySubtitle.clientWidth);
          expect(deploySubtitle.hasAttribute("tabindex")).toBe(false);
        });
        await act(async () => userEvent.hover(deploySubtitle));
        expect(document.querySelector('[role="tooltip"]:not([data-closed])')).toBeNull();

        // Tablet 2-column grid keeps Deploy matching the other tiles' column width.
        container.style.width = "";
        await page.viewport(900, 800);
        await vi.waitFor(() => {
          const tabletBuilder = cardByRole("builder").getBoundingClientRect();
          const tabletDeploy = cardByRole("deploy").getBoundingClientRect();
          const tabletGrid = grid.getBoundingClientRect();
          expect(Math.abs(tabletDeploy.width - tabletBuilder.width)).toBeLessThanOrEqual(1);
          expect(tabletDeploy.width).toBeLessThan(tabletGrid.width * 0.6);
        });

        // Mobile 1-column layout stacks cleanly and wraps subtitles without clipping.
        await page.viewport(375, 812);
        await vi.waitFor(() => {
          const mobileBuilder = cardByRole("builder").getBoundingClientRect();
          const mobileDeploy = cardByRole("deploy").getBoundingClientRect();
          expect(mobileDeploy.width).toBeGreaterThan(250);
          expect(Math.abs(mobileDeploy.width - mobileBuilder.width)).toBeLessThanOrEqual(1);
          expect(releaseSubtitle.scrollWidth).toBeLessThanOrEqual(releaseSubtitle.clientWidth);
        });
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  it("manages curated board tags, preserves legacy tag filtering/editing, and consolidates legacy tags", async () => {
    const legacyItem = {
      ...makeItem("item-legacy", "queued"),
      title: "Fix terrain collision seam",
      itemType: "bug" as const,
      priority: "high" as const,
      tags: ["collision", "ui"] as ReadonlyArray<VibeTag>,
    };
    const curatedItem = {
      ...makeItem("item-curated", "queued"),
      title: "Tighten auth token refresh",
      itemType: "feature" as const,
      priority: "medium" as const,
      tags: ["auth"] as ReadonlyArray<VibeTag>,
    };
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [legacyItem, curatedItem] }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();

      // Desktop filter drawer is collapsed by default; expand it via the desktop Filter toggle.
      expect(container.querySelector('[role="group"][aria-label="Tag filters"]')).toBeNull();
      const filterToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-filter-toggle"]',
      )!;
      await act(async () => {
        filterToggle.click();
      });

      // Legacy tag renders with dashed border in the filter bar and still filters board items.
      const filterBar = container.querySelector('[role="group"][aria-label="Tag filters"]')!;
      const collisionBtn = Array.from(filterBar.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("collision") && btn.hasAttribute("aria-pressed"),
      );
      expect(collisionBtn).toBeDefined();
      expect(collisionBtn?.parentElement?.classList.contains("border-dashed")).toBe(true);

      await act(async () => {
        collisionBtn!.click();
      });
      expect(container.textContent).toContain("Fix terrain collision seam");
      expect(container.textContent).not.toContain("Tighten auth token refresh");

      // Clear filter so both items are visible again.
      const clearBtn = Array.from(filterBar.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Clear"),
      );
      await act(async () => {
        clearBtn!.click();
      });

      // Open Edit tag dialog on legacy "collision" tag and verify 1-click curated merge chip.
      const editCollisionBtn = filterBar.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit collision tag"]',
      )!;
      await act(async () => {
        editCollisionBtn.click();
      });
      const editDialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Merge into curated tag"),
      );
      expect(editDialog).toBeDefined();
      const backendMergeChip = Array.from(
        editDialog!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "backend");
      expect(backendMergeChip).toBeDefined();
      await act(async () => {
        backendMergeChip!.click();
      });
      const editNameInput = editDialog!.querySelector<HTMLInputElement>("#vibe-edit-tag-name")!;
      expect(editNameInput.value).toBe("backend");
      const cancelEditBtn = Array.from(
        editDialog!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Cancel")!;
      await act(async () => {
        cancelEditBtn.click();
      });

      // Open Curated agent tags dialog from the filter bar Manage button.
      const manageBtn = filterBar.querySelector<HTMLButtonElement>(
        'button[aria-label="Manage curated tags"]',
      )!;
      expect(manageBtn.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      await act(async () => {
        manageBtn.click();
      });

      const manageDialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Curated agent tags"),
      )!;
      expect(manageDialog).toBeDefined();
      expect(manageDialog.textContent).toContain("Legacy tags on existing items (1)");

      // Rejects reserved itemType/priority tags inline.
      const addCuratedInput = manageDialog.querySelector<HTMLInputElement>(
        'input[aria-label="Add curated tag"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          addCuratedInput,
          "perf",
        );
        addCuratedInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        addCuratedInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
      expect(manageDialog.querySelector('[role="alert"]')?.textContent).toContain(
        "itemType or priority",
      );

      // Retired AI consolidation migration button is no longer shown in Manage Tags.
      const consolidateBtn = Array.from(
        manageDialog.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Consolidate"));
      expect(consolidateBtn).toBeUndefined();

      // Promote legacy tag "collision", and save custom board allowedTags.
      const allowLegacyBtn = manageDialog.querySelector<HTMLButtonElement>(
        'button[aria-label="Allow legacy tag collision"]',
      )!;
      await act(async () => {
        allowLegacyBtn.click();
      });
      const saveBtn = Array.from(manageDialog.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Save",
      )!;
      await act(async () => {
        saveBtn.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          allowedTags: [
            "ui",
            "ux",
            "mobile",
            "backend",
            "api",
            "auth",
            "data",
            "infra",
            "testing",
            "security",
            "collision",
          ],
        },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("preserves target curated tag color when merging via chip and preserves unsaved Manage tags drafts across live snapshots", async () => {
    const legacyItem = {
      ...makeItem("item-merge", "queued"),
      title: "Consolidate collision seam",
      itemType: "bug" as const,
      priority: "high" as const,
      tags: ["collision"] as ReadonlyArray<VibeTag>,
    };
    const baseSnapshot = makeSnapshot({ items: [legacyItem] });
    const initialSnapshot: VibeBoardSnapshot = {
      ...baseSnapshot,
      board: {
        ...baseSnapshot.board,
        allowedTags: ["rendering", "shaders", "testing"] as ReadonlyArray<VibeTag>,
        tagStyles: {
          "tag:collision": { color: "teal" },
          "tag:shaders": { color: "amber" },
        },
      },
    };
    fixture.boardResult = AsyncResult.success(initialSnapshot);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-filter-toggle"]')
          ?.click();
      });

      // 1. Merging legacy "collision" (teal) into default-colored "testing" (violet) syncs swatch and sends color: null.
      const filterBar = container.querySelector('[role="group"][aria-label="Tag filters"]')!;
      const editCollisionBtn = filterBar.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit collision tag"]',
      )!;
      await act(async () => {
        editCollisionBtn.click();
      });
      const editDialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Merge into curated tag"),
      )!;
      const testingChip = Array.from(editDialog.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "testing",
      )!;
      await act(async () => {
        testingChip.click();
      });
      expect(
        editDialog.querySelector('button[aria-label="Violet"]')?.getAttribute("aria-pressed"),
      ).toBe("true");
      const saveEditBtn = Array.from(editDialog.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Save",
      )!;
      await act(async () => {
        saveEditBtn.click();
      });
      expect(fixture.renameTag).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, fromTag: "collision", toTag: "testing", color: null },
      });

      // 2. Merging into a custom-colored curated tag ("shaders", amber) preserves its customized amber color.
      fixture.renameTag.mockClear();
      await act(async () => {
        editCollisionBtn.click();
      });
      const editDialog2 = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Merge into curated tag"),
      )!;
      const shadersChip = Array.from(
        editDialog2.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "shaders")!;
      await act(async () => {
        shadersChip.click();
      });
      expect(
        editDialog2.querySelector('button[aria-label="Amber"]')?.getAttribute("aria-pressed"),
      ).toBe("true");
      const saveEditBtn2 = Array.from(
        editDialog2.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Save")!;
      await act(async () => {
        saveEditBtn2.click();
      });
      expect(fixture.renameTag).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, fromTag: "collision", toTag: "shaders", color: "amber" },
      });

      // 3. Open Manage curated tags, edit draft + unsaved input, then push a fresh snapshot with a new allowedTags array ref.
      const manageBtn = filterBar.querySelector<HTMLButtonElement>(
        'button[aria-label="Manage curated tags"]',
      )!;
      await act(async () => {
        manageBtn.click();
      });
      const manageDialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Curated agent tags"),
      )!;
      const addInput = manageDialog.querySelector<HTMLInputElement>(
        'input[aria-label="Add curated tag"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          addInput,
          "terrain",
        );
        addInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        addInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          addInput,
          "clouds",
        );
        addInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(manageDialog.textContent).toContain("terrain");
      expect(addInput.value).toBe("clouds");

      // Simulate a live WebSocket snapshot with a freshly decoded allowedTags array reference.
      fixture.boardResult = AsyncResult.success({
        ...initialSnapshot,
        items: [{ ...legacyItem, updatedAt: "2026-12-11T12:00:00.000Z" }],
        board: {
          ...initialSnapshot.board,
          allowedTags: ["rendering", "shaders", "testing"] as ReadonlyArray<VibeTag>,
          updatedAt: "2026-12-11T12:00:00.000Z",
        },
      });
      await render();

      // Unsaved draft tag and in-progress input must survive the live snapshot update.
      expect(manageDialog.textContent).toContain("terrain");
      expect(addInput.value).toBe("clouds");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("consolidates Done cleanup and archive into one compact control without competing Clear buttons or 44px bloat", async () => {
    fixture.clearDone.mockClear();
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async (args?: unknown) => {
      const input = (args as { readonly input?: { readonly dryRun?: boolean } })?.input;
      if (input?.dryRun) {
        return {
          _tag: "Success" as const,
          value: {
            removedWorktrees: 0,
            removedBranches: 0,
            keptWorktrees: 0,
            cleanRemovableCount: 2,
            usage: [
              {
                worktreePath: "/work/empty",
                title: "Empty checkout",
                bytes: 0,
                state: "protected",
              },
              {
                worktreePath: "/work/tree",
                title: "Current work",
                bytes: 3 * 1024 ** 3,
                state: "protected",
              },
              {
                worktreePath: "/Users/me/worktrees/acme/vibe-shipped-1",
                title: "Landed storage feature",
                bytes: 1024 ** 3,
                state: "clean",
              },
            ],
            freeBytes: 12 * 1024 ** 3,
            notes: [],
            keptDetails: [
              {
                itemId: "item-shipped-1",
                title: "Landed storage feature",
                worktreePath: "/Users/me/worktrees/acme/vibe-shipped-1",
                branch: "vibe/shipped-1",
                mergedCommit: "abcdef123456",
                reason: null,
                detail: "Clean and safe to remove.",
                removableCleanly: true,
              },
              {
                itemId: "item-shipped-2",
                title: "Second landed feature",
                worktreePath: "/Users/me/worktrees/acme/vibe-shipped-2",
                branch: "vibe/shipped-2",
                mergedCommit: "fedcba654321",
                reason: null,
                detail: "Clean and safe to remove.",
                removableCleanly: true,
              },
            ],
          },
        };
      }
      return {
        _tag: "Success" as const,
        value: {
          removedWorktrees: 2,
          removedBranches: 2,
          keptWorktrees: 0,
          cleanRemovableCount: 0,
          notes: [],
          keptDetails: [],
        },
      };
    });
    const shippedItem: VibeItem = {
      ...makeItem("item-shipped-1", "done"),
      title: "Landed storage feature",
      workspaceKind: "worktree",
      worktreePath: "/Users/me/worktrees/acme/vibe-shipped-1",
      mergedCommit: "abcdef123456",
      completedAt: "2026-12-10T11:00:00.000Z",
    };
    const snapshot: VibeBoardSnapshot = {
      ...makeSnapshot({ items: [shippedItem] }),
      usesWorktrees: true,
      keptWorktreeCount: 2,
    };
    fixture.boardResult = AsyncResult.success(snapshot);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      // Only one compact cleanup button exists in the Done column — no competing "Clear" button alongside it.
      const cleanupButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).filter((btn) => btn.textContent?.trim() === "Clean up");
      expect(cleanupButtons).toHaveLength(1);
      expect(cleanupButtons[0]!.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      const legacyClearBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Clear");
      expect(legacyClearBtn).toBeUndefined();
      expect(container.textContent).toContain("2 kept worktrees on disk");

      await act(async () => {
        cleanupButtons[0]!.click();
      });
      // Opening the dialog runs a read-only dryRun inspection first.
      expect(fixture.cleanupStorage).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, dryRun: true, measureUsage: true },
      });

      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Storage & archive"),
      );
      expect(dialog).toBeDefined();
      const cleanupPanel = dialog!.querySelector<HTMLElement>('[data-slot="dialog-panel"]');
      expect(cleanupPanel).not.toBeNull();
      expect(Array.from(cleanupPanel!.querySelectorAll("dl dd"), (el) => el.textContent)).toEqual([
        "4.00 GB",
        "",
        "12.0 GB",
      ]);
      const summaries = Array.from(
        cleanupPanel!.querySelectorAll('[aria-label="Worktree disk usage"] summary'),
        (el) => el.textContent,
      );
      expect(summaries).toContain("Empty checkoutProtectedRemoving it frees 0 B");
      expect(summaries).toContain("Current workProtectedRemoving it frees up to 3 GB");
      expect(dialog!.textContent).toContain(
        "Active work, deployments and Merge History stay protected.",
      );
      expect(
        cleanupPanel!.querySelector('section[aria-label="Kept worktrees on disk"]'),
      ).not.toBeNull();
      expect(
        cleanupPanel!.querySelector('section[aria-label="Finished Staged archive"]'),
      ).not.toBeNull();

      const perWorktree = cleanupPanel!.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Worktree disk usage"] summary button',
      );
      expect(perWorktree).toHaveLength(2);
      await act(async () => {
        perWorktree[0]!.click();
      });
      expect(fixture.cleanupStorage).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, onlyCleanPath: shippedItem.worktreePath },
      });

      const removeCleanBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Remove 2 clean worktrees"),
      );
      expect(removeCleanBtn).toBeDefined();
      await act(async () => {
        removeCleanBtn!.click();
      });
      expect(fixture.cleanupStorage).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID },
      });

      const clearDoneBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Clear 1 finished"),
      );
      expect(clearDoneBtn).toBeDefined();
      await act(async () => {
        clearDoneBtn!.click();
      });
      expect(fixture.clearDone).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID },
      });
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  it("wraps the sibling Accept as Done dialog body inside DialogPanel for consistent horizontal padding", async () => {
    const needsYouItem: VibeItem = {
      ...makeItem("item-accept-panel", "needs-you"),
      title: "Verify accept dialog inset",
      workspaceKind: "worktree",
      branch: "vibe/accept-inset",
      baseBranch: "main",
      worktreePath: "/Users/me/worktrees/acme/vibe-accept-inset",
      reviewRound: 2,
      attention: {
        kind: "review-cap",
        message: "Reached max review rounds.",
        at: "2026-12-10T11:30:00.000Z",
      },
    };
    const review: VibeReview = {
      reviewId: "review-accept-panel-2" as VibeReview["reviewId"],
      itemId: needsYouItem.itemId,
      round: 2,
      reviewerThreadId: "vibe-review:accept-panel:2" as ThreadId,
      status: "failed",
      targetGrade: "A",
      grades: [{ discipline: "UX", grade: "B+", findings: "Looks clean." }],
      summary: "Solid implementation.",
      reviewedCommit: "1234567890abcdef1234567890abcdef12345678",
      createdAt: "2026-12-10T11:20:00.000Z",
      completedAt: "2026-12-10T11:25:00.000Z",
    };
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items: [needsYouItem], reviews: [review] }),
      usesWorktrees: true,
      activeDeployCount: 1,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const actionsMenuBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).find(
        (btn) => btn.getAttribute("aria-label") === "Reorder or move Verify accept dialog inset",
      );
      expect(actionsMenuBtn).toBeDefined();
      await act(async () => actionsMenuBtn!.click());

      const acceptMenuItem = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes("Accept as Staged"));
      expect(acceptMenuItem).toBeDefined();
      await act(async () => acceptMenuItem!.click());

      const acceptDialog = Array.from(
        document.querySelectorAll<HTMLElement>('[role="dialog"]'),
      ).find((el) => el.textContent?.includes("Accept Round 2"));
      expect(acceptDialog).toBeDefined();
      expect(acceptDialog!.querySelector('[data-slot="dialog-header"]')).not.toBeNull();
      expect(acceptDialog!.querySelector('[data-slot="dialog-footer"]')).not.toBeNull();
      const acceptPanel = acceptDialog!.querySelector<HTMLElement>('[data-slot="dialog-panel"]');
      expect(acceptPanel).not.toBeNull();
      expect(acceptPanel!.textContent).toContain("active deployment");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("avoids dead-end Clean up when 0 clean worktrees are removable, explains kept dirty worktrees, supports discard, and communicates active merge/deploy protection", async () => {
    fixture.clearDone.mockClear();
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async (args?: unknown) => {
      const input = (
        args as {
          readonly input?: { readonly dryRun?: boolean; readonly forceRemoveItemIds?: string[] };
        }
      )?.input;
      if (input?.forceRemoveItemIds && input.forceRemoveItemIds.length > 0) {
        return {
          _tag: "Success" as const,
          value: {
            removedWorktrees: input.forceRemoveItemIds.length,
            removedBranches: input.forceRemoveItemIds.length,
            keptWorktrees: 0,
            cleanRemovableCount: 0,
            notes: [],
            keptDetails: [],
          },
        };
      }
      return {
        _tag: "Success" as const,
        value: {
          removedWorktrees: 0,
          removedBranches: 0,
          keptWorktrees: 2,
          cleanRemovableCount: 0,
          notes: [],
          keptDetails: [
            {
              itemId: "item-dirty-1",
              title: "Shipped feature A",
              worktreePath: "/Users/me/worktrees/acme/vibe-dirty-1",
              branch: "vibe/dirty-1",
              discardToken: "token-dirty-1",
              discardable: true,
              mergedCommit: "aaaa1111bbbb",
              reason: "uncommitted-changes",
              detail: "2 uncommitted or untracked changes in worktree.",
              removableCleanly: false,
              dirtyFiles: ["dist/app.js", "scratch.log"],
            },
            {
              itemId: "item-dirty-2",
              title: "Shipped feature B",
              worktreePath: "/Users/me/worktrees/acme/vibe-dirty-2",
              branch: "vibe/dirty-2",
              discardToken: "token-dirty-2",
              discardable: true,
              mergedCommit: "cccc2222dddd",
              reason: "uncommitted-changes",
              detail: "1 uncommitted or untracked change in worktree.",
              removableCleanly: false,
              dirtyFiles: ["build/cache.json"],
            },
          ],
        },
      };
    });

    const dirtyDone1: VibeItem = {
      ...makeItem("item-dirty-1", "done"),
      title: "Shipped feature A",
      workspaceKind: "worktree",
      worktreePath: "/Users/me/worktrees/acme/vibe-dirty-1",
      mergedCommit: "aaaa1111bbbb",
      completedAt: "2026-12-10T11:00:00.000Z",
    };
    const dirtyDone2: VibeItem = {
      ...makeItem("item-dirty-2", "done"),
      title: "Shipped feature B",
      workspaceKind: "worktree",
      worktreePath: "/Users/me/worktrees/acme/vibe-dirty-2",
      mergedCommit: "cccc2222dddd",
      completedAt: "2026-12-10T11:05:00.000Z",
    };
    const heldDone: VibeItem = {
      ...makeItem("item-held-done", "done"),
      title: "Deploy-held done item",
      workspaceKind: "worktree",
      mergedCommit: "eeee3333ffff",
      completedAt: "2026-12-10T11:10:00.000Z",
    };
    const mergingItem: VibeItem = {
      ...makeItem("item-merging", "merging"),
      title: "Currently merging item",
      workspaceKind: "worktree",
    };
    const snapshot: VibeBoardSnapshot = {
      ...makeSnapshot({ items: [dirtyDone1, dirtyDone2, heldDone, mergingItem] }),
      usesWorktrees: true,
      keptWorktreeCount: 2,
      activeDeployCount: 1,
      deployHolds: [
        {
          releaseId: "release-hold-1" as VibeReleaseHistoryEntry["releaseId"],
          itemId: heldDone.itemId,
        },
      ],
    };
    fixture.boardResult = AsyncResult.success(snapshot);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const cleanupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Clean up",
      );
      expect(cleanupBtn).toBeDefined();
      await act(async () => {
        cleanupBtn!.click();
      });

      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Storage & archive"),
      );
      expect(dialog).toBeDefined();
      // Active merge, active deploy, and deploy-held item are explicitly called out as protected.
      expect(dialog!.textContent).toContain("1 active merge");
      expect(dialog!.textContent).toContain("1 active deploy");
      expect(dialog!.textContent).toContain("1 deploy-held item");
      // Clearable done count excludes the deploy-held done item (2 clearable, not 3).
      expect(dialog!.textContent).toContain("Clear 2 finished");
      expect(dialog!.textContent).toContain(
        "1 finished item linked to an active deploy hold will be kept.",
      );

      // No dead-end "Remove ... clean worktrees" button when 0 clean worktrees are removable.
      expect(
        Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).some((btn) =>
          btn.textContent?.includes("clean worktree"),
        ),
      ).toBe(false);
      expect(dialog!.textContent).toContain("Expand a row to see why it’s kept.");
      expect(dialog!.textContent).toContain("Shipped feature A");
      expect(dialog!.textContent).toContain("dist/app.js");
      expect(dialog!.textContent).toContain("scratch.log");

      // Batch discard requires explicit confirmation and passes forceRemoveItemIds.
      const batchBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Discard all 2 merged worktrees"),
      );
      expect(batchBtn).toBeDefined();
      await act(async () => {
        batchBtn!.click();
      });
      const confirmBatchBtn = Array.from(
        dialog!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.includes("Discard 2 merged"));
      expect(confirmBatchBtn).toBeDefined();
      await act(async () => {
        confirmBatchBtn!.click();
      });
      expect(fixture.cleanupStorage).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          forceRemoveItemIds: ["item-dirty-1", "item-dirty-2"],
          discardTokens: ["token-dirty-1", "token-dirty-2"],
        },
      });
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  it("keeps the Done cleanup dialog stable across live board snapshot updates, supports discarding orphaned worktrees and tailored unmerged-commit copy, and hides 0-item cleanup footer on deploy-held-only folder boards", async () => {
    fixture.clearDone.mockClear();
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async (args?: unknown) => {
      const input = (
        args as {
          readonly input?: { readonly dryRun?: boolean; readonly forceRemovePaths?: string[] };
        }
      )?.input;
      if (input?.forceRemovePaths && input.forceRemovePaths.length > 0) {
        return {
          _tag: "Success" as const,
          value: {
            removedWorktrees: input.forceRemovePaths.length,
            removedBranches: input.forceRemovePaths.length,
            keptWorktrees: 0,
            cleanRemovableCount: 0,
            notes: [],
            keptDetails: [],
          },
        };
      }
      return {
        _tag: "Success" as const,
        value: {
          removedWorktrees: 0,
          removedBranches: 0,
          keptWorktrees: 1,
          cleanRemovableCount: 0,
          notes: [],
          keptDetails: [
            {
              itemId: null,
              title: null,
              worktreePath: "/Users/me/worktrees/acme/vibe-orphan-unmerged",
              deletedItemId: "deleted-card",
              discardable: true,
              branch: "vibe/orphan-unmerged",
              discardToken: "token-orphan-unmerged",
              mergedCommit: null,
              reason: "unmerged-commits",
              detail:
                "Branch has commits not yet merged into main. Local files or directories (1 tracked edit, 1 ignored).",
              dirtyFileCount: 2,
              ignoredFileCount: 1,
              dirtyFiles: ["app.ts", "Ignored · .env"],
              removableCleanly: false,
            },
          ],
        },
      };
    });

    const workingItem = makeItem("item-live-1", "working");
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items: [workingItem] }),
      usesWorktrees: true,
      keptWorktreeCount: 1,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const cleanupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Clean up",
      );
      expect(cleanupBtn).toBeDefined();
      await act(async () => {
        cleanupBtn!.click();
      });
      expect(fixture.cleanupStorage).toHaveBeenCalledTimes(1);

      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Storage & archive"),
      );
      expect(dialog).toBeDefined();
      expect(dialog!.textContent).toContain("Orphaned");
      expect(dialog!.textContent).toContain("Unmerged commits");
      expect(dialog!.textContent).toContain(
        "The owning item was deleted. Its worktree remains on disk.",
      );

      const discardBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Discard worktree",
      );
      expect(discardBtn).toBeDefined();
      await act(async () => {
        discardBtn!.click();
      });
      expect(dialog!.textContent).toContain(
        "You will lose its unmerged commits and local files, including ignored files and directories.",
      );
      expect(dialog!.textContent).toContain("1 tracked edit, 1 ignored");
      expect(dialog!.textContent).toContain("Ignored · .env");

      // Simulate live WebSocket board updates arriving while the inline confirmation is open.
      for (let tick = 1; tick <= 3; tick += 1) {
        fixture.boardResult = AsyncResult.success({
          ...makeSnapshot({
            items: [{ ...workingItem, updatedAt: `2026-12-10T12:0${tick}:00.000Z` }],
          }),
          usesWorktrees: true,
          keptWorktreeCount: 1,
        });
        await render();
      }

      // Live updates must NOT re-trigger dryRun inspection or unmount the open confirmation prompt.
      expect(fixture.cleanupStorage).toHaveBeenCalledTimes(1);
      const confirmDiscardBtn = Array.from(
        dialog!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Confirm discard");
      expect(confirmDiscardBtn).toBeDefined();
      await act(async () => {
        confirmDiscardBtn!.click();
      });
      expect(fixture.cleanupStorage).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          forceRemovePaths: ["/Users/me/worktrees/acme/vibe-orphan-unmerged"],
          discardTokens: ["token-orphan-unmerged"],
        },
      });

      const closeBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Close",
      );
      await act(async () => {
        closeBtn!.click();
      });

      // Folder-mode board with only a deploy-held Done item (0 clearable, 0 kept worktrees) hides the "0 finished items" / Clean up footer.
      const heldFolderDone: VibeItem = {
        ...makeItem("item-folder-held", "done"),
        workspaceKind: "folder",
        mergedCommit: null,
      };
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ items: [heldFolderDone] }),
        usesWorktrees: false,
        keptWorktreeCount: 0,
        deployHolds: [
          {
            releaseId: "release-folder-hold" as VibeReleaseHistoryEntry["releaseId"],
            itemId: heldFolderDone.itemId,
          },
        ],
      });
      await render();
      expect(container.textContent).not.toContain("0 finished items");
      expect(
        Array.from(container.querySelectorAll<HTMLButtonElement>("button")).some(
          (btn) => btn.textContent?.trim() === "Clean up",
        ),
      ).toBe(false);
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  /** One ticket in each lane that can wait for a busy computer, and one that merges normally. */
  const computerWaits = (since: string) => {
    const waiting = (id: string, status: VibeItem["status"], title: string): VibeItem => ({
      ...makeItem(id, status),
      title,
      workspaceKind: "worktree",
      branch: `vibe/${id}`,
      reviewRound: NonNegativeInt.make(1),
      computerWait: { since },
      // What it did last is hours old, which says nothing about a ticket that only waits.
      workerActivityState: "running",
      lastWorkerActivityAt: "2026-12-10T09:00:00.000Z",
    });
    const review = {
      reviewId: "review-waits" as VibeReview["reviewId"],
      itemId: "waits-review" as VibeItemId,
      round: 1,
      status: "running",
      targetGrade: "A-",
      grades: [{ discipline: "Engineering", grade: "A", findings: "Good." }],
      summary: "Reviewed.",
      reviewedCommit: "abcdef1234567890",
    } as unknown as VibeReview;
    return {
      ...makeSnapshot({
        usesWorktrees: true,
        items: [
          waiting("waits-review", "reviewing", "Keep the search panel open while results refresh"),
          waiting("waits-merge", "merging", "Remember the last opened project after a restart"),
          { ...makeItem("merges", "merging"), title: "Sort projects by name" },
        ],
      }),
      reviews: [review],
    };
  };

  it("keeps a ticket that waits for a busy computer in its lane, with Retry and without a warning", async () => {
    const since = "2026-12-10T12:00:00.000Z";
    fixture.nowMs = Date.parse(since) + 65 * 60_000;
    fixture.retryItem.mockClear();
    fixture.boardResult = AsyncResult.success(computerWaits(since));
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const lines = [
        ...container.querySelectorAll<HTMLElement>('[data-testid^="vibe-item-computer-wait-"]'),
      ];
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line.textContent).toBe(
          "Waiting for this computer to have time to check the work. It will carry on by itself. Waiting 1 h 5 min.",
        );
        expect(line.outerHTML).not.toMatch(/amber|triangle/u);
      }
      expect(container.querySelector("[data-worker-activity-state]")).toBeNull();
      expect(container.querySelector('[data-testid="vibe-board-attention-banner"]')).toBeNull();
      expect(container.textContent).toContain("Waiting to merge");
      const retries = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
        (button) => button.textContent === "Retry",
      );
      // The ticket that merges normally has nothing to retry.
      expect(retries.map((button) => button.getAttribute("aria-label"))).toEqual([
        "Retry Keep the search panel open while results refresh",
        "Retry Remember the last opened project after a restart",
      ]);
      await act(async () => retries[1]!.click());
      expect(fixture.retryItem).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: "waits-merge" },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "fits a ticket that waits for a busy computer on phones and desktop",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const capture = import.meta.env.VITE_CAPTURE_COMPUTER_WAIT === "1";
      const since = "2026-12-10T12:00:00.000Z";
      fixture.nowMs = Date.parse(since) + 12 * 60_000;
      const hadDark = document.documentElement.classList.contains("dark");
      const hadNoTransitions = document.documentElement.classList.contains("no-transitions");
      document.documentElement.classList.add("no-transitions");
      const expectInside = (element: HTMLElement, width: number) => {
        const rect = element.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(width);
        expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
        // Every word of it shows.
        expect(element.scrollHeight).toBeLessThanOrEqual(element.clientHeight + 1);
      };
      try {
        for (const [width, height] of [
          [320, 700],
          [430, 932],
          [1280, 800],
        ] as const) {
          for (const dark of [false, true]) {
            document.documentElement.classList.toggle("dark", dark);
            await page.viewport(width, height);
            fixture.boardResult = AsyncResult.success(computerWaits(since));
            const container = document.createElement("div");
            container.style.cssText = "display:flex;flex-direction:column;height:100dvh";
            document.body.append(container);
            const { render, unmount } = renderBoard(container);
            try {
              await render();
              const lane = (key: string) =>
                container.querySelector<HTMLButtonElement>(`[role="tab"][id$="-tab-${key}"]`)!;
              const line = (id: string) =>
                container.querySelector<HTMLElement>(
                  `[data-testid="vibe-item-computer-wait-${id}"]`,
                )!;
              for (const [id, key] of [
                ["waits-review", "in-review"],
                ["waits-merge", "done"],
              ] as const) {
                if (width < 768) await act(async () => lane(key).click());
                expect(line(id).textContent).toContain("Waiting 12 min.");
                expectInside(line(id), width);
                const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
                  (button) =>
                    button.textContent === "Retry" && button.getBoundingClientRect().width > 0,
                )!;
                expect(retry.getBoundingClientRect().height).toBeLessThan(36);
                if (capture) {
                  await page.screenshot({
                    path: `../../../../../.solla-cache/computer-wait/${id}-${width}-${dark ? "dark" : "light"}.png`,
                  });
                }
              }
            } finally {
              await unmount();
              container.remove();
            }
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        document.documentElement.classList.toggle("no-transitions", hadNoTransitions);
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "fits the finished-worktrees line, a waiting card and every kind of kept row on phones and desktop",
    async () => {
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const GB = 1024 ** 3;
      // One size is still missing, which makes the longest line.
      const finished = {
        ...finishedWorktrees,
        privateBytes: NonNegativeInt.make(11 * GB),
        unmeasured: NonNegativeInt.make(1),
      };
      const waiting: VibeItem = {
        ...makeItem("waiting", "queued"),
        title: "Add keyboard shortcuts",
        worktreeBytes: NonNegativeInt.make(75 * GB),
        worktreePrivateBytes: NonNegativeInt.make(11 * GB),
        spaceWait: {
          message: "Not enough room.",
          neededBytes: NonNegativeInt.make(14 * GB),
          freeBytes: NonNegativeInt.make(9 * GB),
          finishedWorktrees: finished,
        },
      };
      const usageRow = (name: string, title: string, gb: number, fields: object = {}) => ({
        worktreePath: `/Users/me/worktrees/acme/vibe-${name}`,
        title,
        bytes: gb * GB,
        state: "protected",
        ...fields,
      });
      const keptRow = (name: string, title: string, fields: object) => ({
        itemId: `item-${name}`,
        title,
        worktreePath: `/Users/me/worktrees/acme/vibe-${name}`,
        branch: `vibe/${name}`,
        mergedCommit: "abcdef123456",
        reason: "remove-failed",
        detail: "",
        removableCleanly: false,
        keepWorktree: false,
        ...fields,
      });
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: {
          removedWorktrees: 0,
          removedBranches: 0,
          keptWorktrees: 3,
          cleanRemovableCount: 1,
          notes: [],
          freeBytes: 13 * GB,
          usage: [
            usageRow("flags", "Faster startup on slow drives", 75, {
              state: "review",
              privateBytes: NonNegativeInt.make(11 * GB),
            }),
            usageRow("deploying", "Remember the last open tab", 14, {
              cause: "deploy",
              privateBytes: NonNegativeInt.make(10 * GB),
            }),
            usageRow("chat", "Import settings from a file", 9, {
              itemId: "item-chat",
              cause: "chat",
              chatTitle: "Try the importer with a very long list of old settings",
              privateBytes: NonNegativeInt.make(9 * GB),
            }),
            usageRow("failed", "Quieter notifications", 5, {
              itemId: "item-failed",
              cause: "failed-deploy",
              privateBytes: NonNegativeInt.make(5 * GB),
            }),
            usageRow("unknown", "Sort projects by name", 2, { state: "unverified" }),
            usageRow("clean", "Fix the date picker", 20, {
              state: "clean",
              privateBytes: NonNegativeInt.make(1 * GB),
            }),
          ],
          keptDetails: [
            keptRow("flags", "Faster startup on slow drives", {
              cause: "git-flags",
              detail: "1 file is marked skip-worktree.",
              dirtyFiles: ["Skip-worktree · config/local.json"],
              dirtyFileCount: 1,
              discardable: true,
              discardToken: "token-flags",
            }),
            keptRow("unknown", "Sort projects by name", {
              cause: "unknown",
              detail: "Could not verify inactivity.",
            }),
            keptRow("clean", "Fix the date picker", { reason: null, removableCleanly: true }),
          ],
        },
      }));
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ items: [waiting] }),
        usesWorktrees: true,
        finishedWorktrees: finished,
      });
      const hadDark = document.documentElement.classList.contains("dark");
      const container = document.createElement("div");
      container.style.cssText = "display:flex;flex-direction:column;height:100dvh";
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      const expectInside = (element: Element, width: number) => {
        const rect = element.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(width + 1);
        expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
      };
      try {
        for (const [width, height, dark] of [
          [320, 700, false],
          [390, 844, true],
          [430, 932, false],
          [1280, 800, false],
          [1280, 800, true],
        ] as const) {
          document.documentElement.classList.toggle("dark", dark);
          await page.viewport(width, height);
          await render();

          const strip = container.querySelector('[data-testid="vibe-board-finished-worktrees"]')!;
          expectInside(strip, width);
          expect(strip.textContent).toContain(
            "3 finished tickets still have worktrees here. Removing them frees at least 11 GB. 1 size isn't known yet.",
          );
          const seeWhy = strip.querySelector("button")!;
          expect(seeWhy.getBoundingClientRect().height).toBeLessThan(36);
          expect(strip.getBoundingClientRect().height).toBeLessThan(96);

          const pill = container.querySelector('[data-slot="vibe-worktree-size"]')!;
          expectInside(pill, width);
          expect(pill.getBoundingClientRect().height).toBeLessThan(30);

          const wait = container.querySelector(
            '[data-testid="vibe-item-space-wait-waiting"] span',
          )!;
          expect(wait.textContent).toContain("1 size isn't known yet.");
          // Nothing of it is cut off.
          expect(wait.scrollHeight).toBeLessThanOrEqual(wait.clientHeight + 1);

          seeWhy.focus();
          await act(async () => userEvent.keyboard("{Enter}"));
          const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
            el.textContent?.includes("Storage & archive"),
          )!;
          const rows = Array.from(dialog.querySelectorAll("details"));
          expect(
            rows.map((row) => row.querySelector("summary > span > span + span")!.textContent),
          ).toEqual([
            "Hidden Git settingsMerged1 flagged file",
            "Waits for a deploy",
            "Open in a chat",
            "Held by a failed deploy",
            "Reason unknownMerged",
            "Ready to removeMerged",
          ]);
          for (const row of rows) {
            await act(async () => row.querySelector("summary")!.click());
            expect(row.open).toBe(true);
            expectInside(row, width);
          }
          expect(dialog.textContent).not.toContain("/Users/me");
          await act(async () =>
            Array.from(dialog.querySelectorAll("button"))
              .find((button) => button.textContent === "Close")!
              .click(),
          );
          await expect.poll(() => document.activeElement).toBe(seeWhy);
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        fixture.cleanupStorage.mockReset();
        fixture.cleanupStorage.mockImplementation(async () => ({
          _tag: "Success" as const,
          value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
        }));
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "renders unified Done cleanup dialog and pipeline-safe Accept dialog cleanly across mobile (375px), desktop (1280px), and light/dark themes without overflow or 44px button bloat",
    async () => {
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");

      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: {
          removedWorktrees: 0,
          removedBranches: 0,
          keptWorktrees: 2,
          cleanRemovableCount: 0,
          notes: [],
          freeBytes: 28600000000,
          usage: [
            {
              worktreePath: "/work/pending",
              title: "Pending scan",
              bytes: null,
              state: "protected",
            },
            {
              worktreePath:
                "/Users/me/worktrees/acme/vibe-fix-animation-timing-in-the-navigation-preview-12345678",
              title: null,
              state: "unverified",
              bytes: 19200000000,
            },
            {
              worktreePath: "/work/current",
              title:
                "Improve navigation performance on smaller screens without changing the desktop layout",
              state: "protected",
              bytes: 14100000000,
            },
            {
              worktreePath: "/work/second",
              title: "Speed up image loading",
              state: "protected",
              bytes: 3890000000,
            },
            {
              worktreePath: "/Users/me/worktrees/acme/vibe-done-vis",
              title: "Shipped feature with dirty build output",
              state: "review",
              bytes: 502000000,
            },
          ],
          keptDetails: [
            {
              itemId: "item-done-vis",
              keepWorktree: false,
              title: "Shipped feature with dirty build output",
              worktreePath: "/Users/me/worktrees/acme/vibe-done-vis",
              branch: "vibe/done-vis",
              discardToken: "token-done-vis",
              discardable: true,
              mergedCommit: "abcdef123456",
              reason: "unmerged-commits",
              detail:
                "Branch has commits not yet merged into main. Local files or directories (1 tracked edit, 1 ignored).",
              removableCleanly: false,
              ignoredFileCount: 1,
              dirtyFiles: ["app.ts", "Ignored · .env"],
              dirtyFileCount: 2,
            },
            {
              itemId: null,
              title: null,
              worktreePath:
                "/Users/me/worktrees/acme/vibe-fix-animation-timing-in-the-navigation-preview-12345678",
              branch: "vibe/fix-animation-timing-in-the-navigation-preview-12345678",
              mergedCommit: null,
              reason: "uncommitted-changes",
              ignoredFileCount: 17032,
              detail:
                "Local files or directories (17032 ignored). Ignored paths may include build output or private settings.",
              removableCleanly: false,
              dirtyFiles: ["build/a.js", "build/b.js", "build/c.js", "build/d.js", "build/e.js"],
              dirtyFileCount: 17032,
            },
          ],
        },
      }));

      const shippedItem: VibeItem = {
        ...makeItem("item-done-vis", "done"),
        title: "Shipped feature with dirty build output",
        workspaceKind: "worktree",
        worktreePath: "/Users/me/worktrees/acme/vibe-done-vis",
        mergedCommit: "abcdef123456",
        completedAt: "2026-12-10T11:00:00.000Z",
      };
      const needsYouItem: VibeItem = {
        ...makeItem("item-review-cap", "needs-you"),
        title: "Polish archive controls",
        workspaceKind: "worktree",
        branch: "vibe/polish-archive",
        baseBranch: "main",
        worktreePath: "/Users/me/worktrees/acme/vibe-polish",
        reviewRound: 2,
        attention: {
          kind: "review-cap",
          message: "Reached max review rounds.",
          at: "2026-12-10T11:30:00.000Z",
        },
      };
      const mergingItem: VibeItem = {
        ...makeItem("item-merging-vis", "merging"),
        title: "Active merge item",
        workspaceKind: "worktree",
      };
      const review: VibeReview = {
        reviewId: "review-vis-2" as VibeReview["reviewId"],
        itemId: needsYouItem.itemId,
        round: 2,
        reviewerThreadId: "vibe-review:vis:2" as ThreadId,
        status: "failed",
        targetGrade: "A",
        grades: [{ discipline: "UX", grade: "B+", findings: "Looks good." }],
        summary: "Solid implementation.",
        reviewedCommit: "1234567890abcdef1234567890abcdef12345678",
        createdAt: "2026-12-10T11:20:00.000Z",
        completedAt: "2026-12-10T11:25:00.000Z",
      };
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({
          items: [shippedItem, needsYouItem, mergingItem],
          reviews: [review],
        }),
        usesWorktrees: true,
        keptWorktreeCount: 1,
        activeDeployCount: 1,
      });

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      const hadDark = document.documentElement.classList.contains("dark");
      try {
        const assertPaddedDialogAlignment = (
          dialog: HTMLElement,
          viewportWidth: number,
          expectedChildSelectors: readonly string[],
        ) => {
          const dialogRect = dialog.getBoundingClientRect();
          expect(dialogRect.right).toBeLessThanOrEqual(viewportWidth + 1);
          expect(dialogRect.left).toBeGreaterThanOrEqual(-1);
          expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);

          const header = dialog.querySelector<HTMLElement>('[data-slot="dialog-header"]');
          const panel = dialog.querySelector<HTMLElement>('[data-slot="dialog-panel"]');
          const footer = dialog.querySelector<HTMLElement>('[data-slot="dialog-footer"]');
          expect(header).not.toBeNull();
          expect(panel).not.toBeNull();
          expect(footer).not.toBeNull();

          const headerStyle = getComputedStyle(header!);
          const panelStyle = getComputedStyle(panel!);
          const footerStyle = getComputedStyle(footer!);
          const headerPadLeft = Number.parseFloat(headerStyle.paddingLeft);
          const headerPadRight = Number.parseFloat(headerStyle.paddingRight);
          const panelPadLeft = Number.parseFloat(panelStyle.paddingLeft);
          const panelPadRight = Number.parseFloat(panelStyle.paddingRight);
          const footerPadLeft = Number.parseFloat(footerStyle.paddingLeft);
          const footerPadRight = Number.parseFloat(footerStyle.paddingRight);

          expect(panelPadLeft).toBeGreaterThanOrEqual(20);
          expect(panelPadRight).toBeGreaterThanOrEqual(20);
          expect(Math.abs(panelPadLeft - headerPadLeft)).toBeLessThanOrEqual(1);
          expect(Math.abs(panelPadRight - headerPadRight)).toBeLessThanOrEqual(1);
          expect(Math.abs(panelPadLeft - footerPadLeft)).toBeLessThanOrEqual(1);
          expect(Math.abs(panelPadRight - footerPadRight)).toBeLessThanOrEqual(1);
          expect(panel!.scrollWidth).toBeLessThanOrEqual(panel!.clientWidth + 1);

          const headerTitle = header!.querySelector<HTMLElement>('[data-slot="dialog-title"]');
          expect(headerTitle).not.toBeNull();
          const headerInsetLeft = headerTitle!.getBoundingClientRect().left - dialogRect.left;

          for (const selector of expectedChildSelectors) {
            const child = panel!.querySelector<HTMLElement>(selector);
            expect(child, `missing ${selector} inside dialog-panel`).not.toBeNull();
            const childRect = child!.getBoundingClientRect();
            const leftInset = childRect.left - dialogRect.left;
            const rightInset = dialogRect.right - childRect.right;
            expect(leftInset).toBeGreaterThanOrEqual(20);
            expect(rightInset).toBeGreaterThanOrEqual(20);
            expect(Math.abs(leftInset - headerInsetLeft)).toBeLessThanOrEqual(2);
          }
        };

        for (const [width, height, dark] of [
          [1280, 800, false],
          [1280, 800, true],
          [375, 812, false],
          [375, 812, true],
        ] as const) {
          document.documentElement.classList.toggle("dark", dark);
          await page.viewport(width, height);
          await render();

          if (width < 768) {
            const doneTab = Array.from(
              container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
            ).find((btn) => btn.firstElementChild?.textContent === "Staged");
            expect(doneTab).toBeDefined();
            await act(async () => doneTab!.click());
          }

          const cleanupBtn = Array.from(
            container.querySelectorAll<HTMLButtonElement>("button"),
          ).find((btn) => btn.textContent?.trim() === "Clean up");
          expect(cleanupBtn).toBeDefined();
          const btnRect = cleanupBtn!.getBoundingClientRect();
          expect(btnRect.height).toBeGreaterThan(0);
          expect(btnRect.height).toBeLessThan(36);

          await act(async () => cleanupBtn!.click());
          const cleanupDialog = Array.from(
            document.querySelectorAll<HTMLElement>('[role="dialog"]'),
          ).find((el) => el.textContent?.includes("Storage & archive"));
          expect(cleanupDialog).toBeDefined();
          assertPaddedDialogAlignment(cleanupDialog!, width, [
            ":scope > div",
            'section[aria-label="Kept worktrees on disk"]',
            'section[aria-label="Finished Staged archive"]',
          ]);
          expect(cleanupDialog!.textContent).toContain("Owner unknown");
          const rows = cleanupDialog!.querySelectorAll("details");
          expect(rows).toHaveLength(5);
          const pending = rows[4]!;
          const summary = pending.querySelector("summary")!;
          expect(summary.textContent).toBe("Pending scanProtected");
          summary.focus();
          await act(async () => userEvent.keyboard("{Enter}"));
          expect(pending.open).toBe(true);
          expect(document.activeElement).toBe(summary);
          const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
          try {
            await act(async () => userEvent.tab());
            expect(document.activeElement?.textContent).toBe("Copy path");
            await act(async () => userEvent.keyboard("{Enter}"));
            expect(writeText).toHaveBeenCalledWith("/work/pending");
            await act(async () => userEvent.tab({ shift: true }));
          } finally {
            writeText.mockRestore();
          }
          expect(document.activeElement).toBe(summary);
          await act(async () => userEvent.keyboard("{Enter}"));
          expect(pending.open).toBe(false);
          expect(document.activeElement).toBe(summary);
          expect(rows[0]!.textContent).toContain("Owner unknown");
          expect(rows[0]!.textContent).toContain("17,032 ignored files");
          expect(rows[0]!.open).toBe(false);
          expect(rows[0]!.querySelector("summary")!.textContent).not.toContain("build/a.js");
          await act(async () => rows[0]!.querySelector("summary")!.click());
          expect(rows[0]!.open).toBe(true);
          expect(rows[0]!.textContent).toContain("build/a.js");
          expect(rows[0]!.textContent).not.toContain("Discard worktree");
          await act(async () => rows[0]!.querySelector("summary")!.click());
          expect(rows[1]!.textContent).toContain("Protected");
          expect(rows[1]!.textContent).not.toContain("Discard");
          await act(async () => rows[3]!.querySelector("summary")!.click());
          expect(rows[3]!.open).toBe(true);
          const keep = rows[3]!.querySelector<HTMLElement>(
            '[role="switch"][aria-label="Keep worktree"]',
          )!;
          await act(async () => keep.click());
          expect(fixture.setWorktreeRetention).toHaveBeenCalledWith({
            environmentId: ENV_ID,
            input: { projectId: PROJECT_ID, itemId: "item-done-vis", keep: true },
          });
          expect(cleanupDialog!.textContent).not.toContain("Orphaned");
          expect(cleanupDialog!.textContent).toContain("+17,028 more");
          const discardBtn = Array.from(
            cleanupDialog!.querySelectorAll<HTMLButtonElement>("button"),
          ).find((btn) => btn.textContent?.trim() === "Discard worktree");
          expect(discardBtn).toBeDefined();
          expect(discardBtn!.getBoundingClientRect().height).toBeLessThan(36);
          await act(async () => discardBtn!.click());
          expect(cleanupDialog!.textContent).toContain("Confirm discard");
          expect(cleanupDialog!.textContent).toContain(
            "unmerged commits and local files, including ignored files",
          );
          cleanupDialog!
            .querySelector<HTMLElement>('[role="alert"]')!
            .scrollIntoView({ block: "center" });
          const alert = cleanupDialog!.querySelector<HTMLElement>('[role="alert"]')!;
          expect(alert.scrollWidth).toBeLessThanOrEqual(alert.clientWidth + 1);
          const confirmDiscardRect = cleanupDialog!.getBoundingClientRect();
          expect(confirmDiscardRect.right).toBeLessThanOrEqual(width + 1);

          const closeBtn = Array.from(
            cleanupDialog!.querySelectorAll<HTMLButtonElement>("button"),
          ).find((btn) => btn.textContent?.trim() === "Close");
          expect(closeBtn).toBeDefined();
          await act(async () => closeBtn!.click());

          if (width < 768) {
            const needsTab = Array.from(
              container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
            ).find((btn) => btn.firstElementChild?.textContent === "Needs you");
            expect(needsTab).toBeDefined();
            await act(async () => needsTab!.click());
          }

          const actionsMenuBtn = Array.from(
            container.querySelectorAll<HTMLButtonElement>("button"),
          ).find(
            (btn) => btn.getAttribute("aria-label") === "Reorder or move Polish archive controls",
          );
          expect(actionsMenuBtn).toBeDefined();
          await act(async () => actionsMenuBtn!.click());

          const acceptMenuItem = Array.from(
            document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ).find((el) => el.textContent?.includes("Accept as Staged"));
          expect(acceptMenuItem).toBeDefined();
          await act(async () => acceptMenuItem!.click());

          const acceptDialog = Array.from(
            document.querySelectorAll<HTMLElement>('[role="dialog"]'),
          ).find((el) => el.textContent?.includes("Accept Round 2"));
          expect(acceptDialog).toBeDefined();
          expect(acceptDialog!.textContent).toContain("Safely queues behind the active merge");
          expect(acceptDialog!.textContent).toContain("active deployment");
          assertPaddedDialogAlignment(acceptDialog!, width, [":scope > div"]);

          const cancelAccept = Array.from(
            acceptDialog!.querySelectorAll<HTMLButtonElement>("button"),
          ).find((btn) => btn.textContent?.trim() === "Cancel");
          expect(cancelAccept).toBeDefined();
          await act(async () => cancelAccept!.click());
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        fixture.cleanupStorage.mockReset();
        fixture.cleanupStorage.mockImplementation(async () => ({
          _tag: "Success" as const,
          value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
        }));
        await unmount();
        container.remove();
      }
    },
  );

  it("explains truly orphaned worktrees, displays full dirtyFileCount overflow, and suppresses stale orphan rows owned by active/held items", async () => {
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async () => ({
      _tag: "Success" as const,
      value: {
        removedWorktrees: 0,
        removedBranches: 0,
        keptWorktrees: 3,
        cleanRemovableCount: 0,
        notes: [],
        keptDetails: [
          {
            // Stale inspection row matching an active item's path with Windows slash/case variation -> must be suppressed.
            itemId: null,
            title: null,
            worktreePath: "c:/users/me/worktrees/acme/vibe-active-work-11112222",
            branch: "vibe/active-work-11112222",
            mergedCommit: null,
            reason: "uncommitted-changes",
            detail: "33138 uncommitted or untracked changes in worktree.",
            removableCleanly: false,
            dirtyFiles: ["a.txt"],
            dirtyFileCount: 33138,
          },
          {
            // Stale inspection row matching a needs-you item whose worktreePath is null via its 8-char itemId suffix -> must be suppressed.
            itemId: null,
            title: null,
            worktreePath: "/Users/me/worktrees/acme/vibe-setup-failed-abcd1234",
            branch: "vibe/setup-failed-abcd1234",
            mergedCommit: null,
            reason: "uncommitted-changes",
            detail: "50 uncommitted or untracked changes in worktree.",
            removableCleanly: false,
          },
          {
            itemId: null,
            title: null,
            worktreePath: "/worktrees/acme/vibe-unknown",
            branch: null,
            mergedCommit: null,
            reason: "remove-failed",
            detail: "Missing deletion evidence.",
            removableCleanly: false,
          },
          {
            // Truly orphaned worktree with large dirtyFileCount -> rendered with clear explanation and accurate +N more count.
            itemId: null,
            title: null,
            worktreePath: "/Users/me/worktrees/acme/vibe-true-orphan-99990000",
            deletedItemId: "deleted-card",
            discardable: true,
            branch: "vibe/true-orphan-99990000",
            discardToken: "token-true-orphan-99990000",
            mergedCommit: null,
            reason: "uncommitted-changes",
            detail: "120 uncommitted or untracked changes in worktree.",
            removableCleanly: false,
            dirtyFiles: [
              "src/a.ts",
              "src/b.ts",
              "src/c.ts",
              "src/d.ts",
              "src/e.ts",
              "src/f.ts",
              "src/g.ts",
              "src/h.ts",
            ],
            dirtyFileCount: 120,
          },
        ],
      },
    }));

    const activeItem: VibeItem = {
      ...makeItem("11112222-aaaa-bbbb-cccc-000000000001", "working"),
      workspaceKind: "worktree",
      worktreePath: "C:\\Users\\Me\\worktrees\\acme\\vibe-active-work-11112222",
      branch: "vibe/active-work-11112222",
    };
    const setupFailedItem: VibeItem = {
      ...makeItem("abcd1234-aaaa-bbbb-cccc-000000000002", "needs-you"),
      workspaceKind: null,
      worktreePath: null,
      branch: null,
    };
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items: [activeItem, setupFailedItem] }),
      usesWorktrees: true,
      keptWorktreeCount: 1,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const cleanupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Clean up",
      );
      expect(cleanupBtn).toBeDefined();
      await act(async () => {
        cleanupBtn!.click();
      });

      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Storage & archive"),
      );
      expect(dialog).toBeDefined();
      // Active and setup-failed items must NEVER appear as Orphaned or offer Discard worktree.
      expect(dialog!.textContent).not.toContain("vibe-active-work-11112222");
      expect(dialog!.textContent).not.toContain("vibe-setup-failed-abcd1234");
      // Truly orphaned worktree IS shown with explicit explanation and accurate +116 more count (120 - 4 shown).
      expect(dialog!.textContent).toContain("vibe-true-orphan-99990000");
      expect(dialog!.textContent).toContain("Orphaned");
      expect(dialog!.textContent).toContain(
        "The owning item was deleted. Its worktree remains on disk.",
      );
      expect(dialog!.textContent).toContain("Owner unknown");
      const unknown = Array.from(dialog!.querySelectorAll("details")).find((row) =>
        row.textContent?.includes("…/acme/vibe-unknown"),
      );
      expect(unknown?.textContent).toContain("Copy path");
      expect(unknown?.textContent).not.toContain("Discard");
      expect(dialog!.textContent).not.toContain("Discard all");
      expect(dialog!.textContent).toContain("+116 more");
      expect(dialog!.textContent).not.toContain("+4 more");

      const discardBtns = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).filter(
        (btn) => btn.textContent?.trim() === "Discard worktree",
      );
      expect(discardBtns).toHaveLength(1);
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  it("resets a queued item from its storage row and labels what a reset left behind", async () => {
    const queued: VibeItem = {
      ...makeItem("abcd1234-aaaa-bbbb-cccc-000000000003", "queued"),
      workspaceKind: "worktree",
      worktreePath: "/worktrees/acme/vibe-settings-page-abcd1234",
      branch: "vibe/settings-page-abcd1234",
    };
    const working: VibeItem = {
      ...makeItem("dcba4321-aaaa-bbbb-cccc-000000000004", "working"),
      workspaceKind: "worktree",
      worktreePath: "/worktrees/acme/vibe-busy-dcba4321",
      branch: "vibe/busy-dcba4321",
    };
    // The folder of an earlier attempt, named after the queued item that let go of it.
    const leftover = {
      itemId: null,
      title: "Settings page",
      worktreePath: "/worktrees/acme/vibe-settings-old-abcd1234",
      deletedItemId: queued.itemId,
      deletedCheckoutId: "checkout-1",
      leftByReset: true,
      keepWorktree: false,
      discardable: true,
      discardToken: "token-left",
      branch: "vibe/settings-old-abcd1234",
      mergedCommit: null,
      reason: "uncommitted-changes",
      detail: "1 uncommitted change.",
      dirtyFileCount: 1,
      dirtyFiles: ["app.ts"],
      removableCleanly: false,
    };
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async () => ({
      _tag: "Success" as const,
      value: {
        removedWorktrees: 0,
        removedBranches: 0,
        keptWorktrees: 1,
        cleanRemovableCount: 0,
        notes: [],
        keptDetails: [leftover],
        usage: [queued, working].map((item) => ({
          worktreePath: item.worktreePath,
          itemId: item.itemId,
          title: item.title,
          state: "protected",
          bytes: 4096,
        })),
      },
    }));
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items: [queued, working] }),
      usesWorktrees: true,
      keptWorktreeCount: 1,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    const buttonIn = (scope: ParentNode, label: string) =>
      Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      );
    try {
      await render();
      await act(async () => buttonIn(container, "Clean up")!.click());
      const rows = Array.from(document.querySelectorAll('[role="dialog"] details'));
      const rowOf = (path: string) =>
        rows.find((row) => row.textContent?.includes(`…/${path.split("/").slice(-2).join("/")}`))!;
      expect(buttonIn(rowOf(working.worktreePath!), "Reset…")).toBeUndefined();
      const left = rowOf(leftover.worktreePath);
      expect(left.textContent).toContain("Left by a reset");
      expect(left.textContent).toContain("Its item was reset and no longer uses this worktree.");
      expect(left.textContent).not.toContain("Orphaned");
      expect(buttonIn(left, "Reset…")).toBeUndefined();
      expect(buttonIn(left, "Discard worktree")).toBeDefined();

      await act(async () => buttonIn(rowOf(queued.worktreePath!), "Reset…")!.click());
      const confirm = document.querySelector('[role="alertdialog"]')!;
      expect(fixture.cleanupStorage).toHaveBeenCalledTimes(1);
      await act(async () => buttonIn(confirm, "Reset item")!.click());
      expect(fixture.resetItem).toHaveBeenCalledExactlyOnceWith({
        environmentId: "env-1",
        input: { itemId: queued.itemId },
      });
      // The list and its sizes are read again.
      expect(fixture.cleanupStorage).toHaveBeenCalledTimes(2);
      expect(fixture.cleanupStorage).toHaveBeenLastCalledWith(
        expect.objectContaining({ input: expect.objectContaining({ dryRun: true }) }),
      );
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  it("says what finished tickets use while space is short, and opens the reasons from there", async () => {
    const worktreePath = "/Users/me/worktrees/acme/vibe-shipped";
    const waiting: VibeItem = {
      ...makeItem("waiting", "queued"),
      spaceWait: {
        message: "Not enough room.",
        neededBytes: NonNegativeInt.make(14 * 1024 ** 3),
        freeBytes: NonNegativeInt.make(9 * 1024 ** 3),
        finishedWorktrees,
      },
    };
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async () => ({
      _tag: "Success" as const,
      value: {
        removedWorktrees: 0,
        removedBranches: 0,
        keptWorktrees: 0,
        cleanRemovableCount: 0,
        notes: [],
        keptDetails: [],
        usage: [
          {
            worktreePath,
            title: "Shipped card",
            state: "protected",
            cause: "chat",
            chatTitle: "Poke at the result",
            bytes: 4096,
          },
          {
            worktreePath: "/Users/me/worktrees/acme/vibe-held",
            itemId: "held",
            title: "Held card",
            state: "protected",
            cause: "failed-deploy",
            bytes: 2048,
          },
        ],
      },
    }));
    // No worktrees in use and nothing cleanup counts: only the line points here.
    const held: VibeItem = { ...makeItem("held", "done"), title: "Held card" };
    const quiet = makeSnapshot({ items: [waiting, held] });
    fixture.boardResult = AsyncResult.success({ ...quiet, finishedWorktrees });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    const strip = () => container.querySelector('[data-testid="vibe-board-finished-worktrees"]');
    try {
      await render();
      expect(strip()?.querySelector('[role="status"]')?.textContent).toBe(
        "3 finished tickets still have worktrees here. Removing them frees up to 52 GB.",
      );
      expect(strip()!.closest('[data-testid="vibe-board-alerts"]')).not.toBeNull();
      expect(
        container.querySelector('[data-testid="vibe-item-space-wait-waiting"]')?.textContent,
      ).toContain("3 finished tickets still have worktrees here. Removing them frees up to 52 GB.");

      await act(async () => strip()!.querySelector("button")!.click());
      const [row, heldRow] = document.querySelectorAll('[role="dialog"] details');
      const openItem = (of: Element) =>
        Array.from(of.querySelectorAll("button")).find(
          (button) => button.textContent === "Open item",
        );
      expect(row!.querySelector("summary")!.textContent).toContain("Open in a chat");
      // Its ticket is gone from the board.
      expect(openItem(row!)).toBeUndefined();
      expect(row!.textContent).toContain(
        "Answer anything the chat “Poke at the result” still asks",
      );
      expect(row!.textContent).toContain("…/acme/vibe-shipped");
      expect(row!.textContent).not.toContain("/Users/me");

      // The way out of a failed deploy is in its ticket.
      expect(heldRow!.textContent).toContain("open it and choose Delete item");
      await act(async () => openItem(heldRow!)!.click());
      const ticket = document.querySelector('[role="dialog"]')!;
      expect(ticket.textContent).not.toContain("Storage & archive");
      expect(ticket.textContent).toContain("Held card");

      fixture.boardResult = AsyncResult.success(quiet);
      await render();
      expect(strip()).toBeNull();
      expect(container.querySelector('[data-testid="vibe-board-alerts"]')).toBeNull();
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  it("lets the user inspect and discard an orphaned worktree with Git index flags instead of showing a dead end", async () => {
    fixture.cleanupStorage.mockClear();
    fixture.cleanupStorage.mockImplementation(async (args?: unknown) => {
      const payload = args as
        | {
            readonly input?: {
              readonly dryRun?: boolean;
              readonly forceRemovePaths?: string[];
              readonly discardTokens?: string[];
            };
          }
        | undefined;
      if (payload?.input?.forceRemovePaths?.length) {
        return {
          _tag: "Success" as const,
          value: {
            removedWorktrees: 1,
            removedBranches: 1,
            keptWorktrees: 0,
            cleanRemovableCount: 0,
            notes: [],
            keptDetails: [],
            usage: [],
          },
        };
      }
      return {
        _tag: "Success" as const,
        value: {
          removedWorktrees: 0,
          removedBranches: 0,
          keptWorktrees: 1,
          cleanRemovableCount: 0,
          notes: [],
          freeBytes: 80 * 1024 ** 3,
          usage: [
            {
              worktreePath: "/Users/me/worktrees/acme/vibe-flagged-orphan-1234abcd",
              title: null,
              bytes: 5 * 1024 ** 3,
              state: "review" as const,
            },
          ],
          keptDetails: [
            {
              itemId: null,
              deletedItemId: "deleted-flagged",
              deletedCheckoutId: "chk-flagged",
              keepWorktree: false,
              discardable: true,
              discardToken: "token-flagged-1234",
              title: null,
              worktreePath: "/Users/me/worktrees/acme/vibe-flagged-orphan-1234abcd",
              branch: "vibe/flagged-orphan-1234abcd",
              mergedCommit: null,
              reason: "remove-failed" as const,
              detail:
                "Git index flags (assume-unchanged on 1 file) hide working-tree edits from automatic cleanup.",
              removableCleanly: false,
              dirtyFiles: ["Assume-unchanged · app.txt"],
              dirtyFileCount: 1,
            },
          ],
        },
      };
    });

    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ items: [] }),
      usesWorktrees: true,
      keptWorktreeCount: 1,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const cleanupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Clean up",
      );
      expect(cleanupBtn).toBeDefined();
      await act(async () => {
        cleanupBtn!.click();
      });

      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((el) =>
        el.textContent?.includes("Storage & archive"),
      );
      expect(dialog).toBeDefined();
      expect(dialog!.textContent).toContain("Orphaned");
      expect(dialog!.textContent).toContain("1 flagged file");
      expect(dialog!.textContent).toContain("assume-unchanged on 1 file");
      expect(dialog!.textContent).toContain("Assume-unchanged · app.txt");
      expect(dialog!.textContent).toContain("Review");

      const discardBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Discard worktree",
      );
      expect(discardBtn).toBeDefined();
      await act(async () => {
        discardBtn!.click();
      });

      expect(dialog!.textContent).toContain(
        "Git index flags, submodules, or unfinished Git metadata may hide local changes",
      );

      const confirmBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Confirm discard",
      );
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn!.click();
      });

      expect(fixture.cleanupStorage).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          discardTokens: ["token-flagged-1234"],
          forceRemovePaths: ["/Users/me/worktrees/acme/vibe-flagged-orphan-1234abcd"],
        },
      });
    } finally {
      fixture.cleanupStorage.mockReset();
      fixture.cleanupStorage.mockImplementation(async () => ({
        _tag: "Success" as const,
        value: { removedWorktrees: 1, removedBranches: 1, keptWorktrees: 0, notes: [] },
      }));
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser).each([false, true])(
    "keeps mobile board controls grouped with long titles and active badges (host vitals and terminal: %s)",
    async (withVitals) => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const workingItem: VibeItem = {
        ...makeItem("active-1", "working"),
        itemType: "feature",
        priority: "medium",
        tags: ["ui" as VibeTag],
      };
      const untaggedItem = makeItem("untagged-1", "queued");
      const baseSnapshot = makeSnapshot({
        status: "running",
        usesWorktrees: true,
        items: [workingItem, untaggedItem],
      });
      const snapshotWithAMinus: VibeBoardSnapshot = {
        ...baseSnapshot,
        board: {
          ...baseSnapshot.board,
          targetGrade: "A-",
        },
      };
      const failedRelease: VibeReleaseHistoryEntry = {
        releaseId: "release-fail-1" as VibeReleaseHistoryEntry["releaseId"],
        projectId: PROJECT_ID,
        releaseVersion: "v1.2.0",
        baseBranch: "main",
        status: "shipped",
        autoApproved: false,
        itemIds: [],
        itemTitles: [],
        landedCommits: [],
        createdAt: snapshotWithAMinus.board.createdAt,
        shippedAt: snapshotWithAMinus.board.updatedAt,
        deployStatus: "failed",
        deployThreadId: null,
        deploySummary: null,
        deployError: "Fixture deploy failed",
        deployStartedAt: null,
        deployCompletedAt: null,
        deployFailureAcknowledgedAt: null,
      };
      fixture.projects = [
        {
          environmentId: ENV_ID,
          id: PROJECT_ID,
          title: "Acme Monorepo Workspace With Long Name",
          workspaceRoot: "/Users/me/acme",
          defaultModelSelection: null,
        },
      ];
      fixture.boardResult = AsyncResult.success({
        ...snapshotWithAMinus,
        recentReleases: [failedRelease],
      });

      if (withVitals) {
        // With both vitals present, wrap the actions as a unit even with every badge active.
        fixture.primaryEnvironmentId = ENV_ID;
        fixture.hostVitalsByEnv.set(ENV_ID, {
          readAt: DateTime.makeUnsafe(0),
          battery: { percent: 100, pluggedIn: true },
          storage: { freeBytes: 8_800_000_000, totalBytes: 500_000_000_000 },
        });
        fixture.boardTerminals = [
          {
            target: {
              environmentId: ENV_ID,
              threadId: `vibe-board-${PROJECT_ID}` as ThreadId,
              terminalId: "term-1",
            },
            state: { hasRunningSubprocess: true },
          },
        ];
      }
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      const visibleButtons = (root: Element) =>
        [...root.querySelectorAll<HTMLButtonElement>("button")].filter((button) => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });

      const distinctRowCenters = (elements: ReadonlyArray<Element>) => {
        const centers: number[] = [];
        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          const centerY = rect.top + rect.height / 2;
          if (!centers.some((existing) => Math.abs(existing - centerY) <= 4)) {
            centers.push(centerY);
          }
        }
        return centers.toSorted((a, b) => a - b);
      };

      try {
        // 1. Narrow phone (375px) with combined long states: single-row header with tappable status light + top-right three-dots menu.
        await page.viewport(375, 812);
        await render();

        const header = container.querySelector<HTMLElement>("header")!;
        const openMobileMenu = async () => {
          const toggle = header.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          if (toggle.getAttribute("aria-expanded") !== "true") {
            await act(async () => toggle.click());
          }
          return document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
        };
        const openFilterFromMenu = async () => {
          const menu = await openMobileMenu();
          await act(async () => {
            menu
              .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-filter-button"]')!
              .click();
          });
        };
        await openFilterFromMenu();
        const filterSheet = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;
        await act(async () => {
          Array.from(filterSheet.querySelectorAll<HTMLButtonElement>("button"))
            .find((b) => b.textContent?.trim() === "ui1")!
            .click();
        });
        await act(async () => {
          Array.from(filterSheet.querySelectorAll<HTMLButtonElement>("button"))
            .find((b) => b.textContent?.trim() === "Done")!
            .click();
        });

        const headerRect = header.getBoundingClientRect();
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

        const heading = header.querySelector<HTMLElement>("h1")!;
        const statusLight = header.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-status-light"]',
        )!;
        const menuBtn = header.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-mobile-menu-toggle"]',
        )!;
        const statusDot = statusLight.querySelector<HTMLElement>("span")!;
        // Status indicator light uses static visual feedback with no continuously repainting animations.
        expect(getComputedStyle(statusDot).animationName).toBe("none");

        if (withVitals) {
          fixture.boardResult = AsyncResult.success({
            ...snapshotWithAMinus,
            repositoryRoot: "/Users/me/acme",
            board: {
              ...snapshotWithAMinus.board,
              status: "paused",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
            },
            items: [{ ...workingItem, status: "queued" }, untaggedItem],
            recentReleases: [failedRelease],
          });
          await render();

          // Open mobile menu -> Models & settings -> modify Builder -> close drawer via Hide button.
          const menu1 = await openMobileMenu();
          await act(async () =>
            menu1
              .querySelector<HTMLButtonElement>('[aria-label="Models and board settings"]')!
              .click(),
          );
          expect(container.querySelector("#vibe-board-model-settings")).not.toBeNull();
          await act(async () =>
            container
              .querySelector<HTMLButtonElement>(
                '[aria-label="Reset Builder to project default model"]',
              )!
              .click(),
          );
          await act(async () =>
            container
              .querySelector<HTMLButtonElement>(
                '[aria-label="Collapse models and board settings"]',
              )!
              .click(),
          );
          expect(container.querySelector("#vibe-board-model-settings")).toBeNull();

          // Reopen consolidated mobile menu and verify all grouped controls (Resume, Release, Settings badge, Project tools, Host vitals) and absence of retired Auto-tag.
          const menu2 = await openMobileMenu();
          expect(menu2.innerText).toContain("100%");
          expect(menu2.innerText).toContain("8.8 GB");
          expect(
            menu2.querySelector('[aria-label="Models and board settings"]')?.textContent,
          ).toMatch(/Models & settings\s*1/);
          expect(
            menu2.querySelector<HTMLButtonElement>('button[aria-label="Auto-tag untagged items"]'),
          ).toBeNull();
          expect(menu2.querySelector('button[aria-label="Show project terminal"]')).not.toBeNull();
          expect(menu2.querySelector('button[aria-label="Actions"]')).not.toBeNull();
          expect(menu2.querySelector('button[aria-label="Git actions"]')).not.toBeNull();
          const resumeBtn = menu2.querySelector<HTMLButtonElement>(
            'button[aria-label="Resume Vibe board"]',
          )!;
          await act(async () => resumeBtn.click());
          expect(fixture.updateBoard).toHaveBeenCalledWith({
            environmentId: ENV_ID,
            input: { projectId: PROJECT_ID, status: "running" },
          });
          await act(async () => menuBtn.click());

          for (const width of [320, 360, 375, 390, 402, 430, 680, 767]) {
            await page.viewport(width, 812);
            await render();
            expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
            expect(heading.offsetWidth).toBeGreaterThan(24);
            if (width <= 375) expect(heading.scrollWidth).toBeGreaterThan(heading.clientWidth);
            expect(header.offsetHeight).toBeLessThanOrEqual(48);
            expect(heading.title).toBe("Acme Monorepo Workspace With Long Name");
            expect(distinctRowCenters([heading, statusLight, menuBtn])).toHaveLength(1);
            for (const button of visibleButtons(header)) {
              const rect = button.getBoundingClientRect();
              expect(rect.height, button.getAttribute("aria-label") ?? button.innerText).toBe(28);
              expect(rect.right).toBeLessThanOrEqual(width);
              expect(
                document
                  .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
                  ?.closest("button"),
              ).toBe(button);
            }
          }

          // While the board reloads, vitals must leave room for navigation and project actions.
          fixture.boardResult = AsyncResult.initial();
          await page.viewport(320, 812);
          await render();
          expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
          expect(header.querySelectorAll('[data-slot="host-vitals-chip"]')).toHaveLength(1);
          expect(heading.offsetWidth).toBeGreaterThan(24);
          return;
        }

        // Every mobile header control stays compact (28px, never bloated to 44px), single-row, and inside header bounds.
        for (const el of [statusLight, menuBtn]) {
          const rect = el.getBoundingClientRect();
          expect(rect.height).toBeLessThanOrEqual(30);
          expect(rect.height).toBeGreaterThanOrEqual(24);
          expect(rect.right).toBeLessThanOrEqual(headerRect.right + 0.5);
          expect(rect.left).toBeGreaterThanOrEqual(headerRect.left - 0.5);
        }
        expect(distinctRowCenters([heading, statusLight, menuBtn])).toHaveLength(1);
        expect(heading.getBoundingClientRect().height).toBeLessThanOrEqual(24);
        expect(headerRect.height).toBeLessThanOrEqual(48);

        // 2. Narrow phone (375px) in active Deploying state: compact sky status light on single row; tapping opens status popover with Open deployments.
        fixture.boardResult = AsyncResult.success({
          ...snapshotWithAMinus,
          activeDeployCount: 1,
          recentReleases: [],
        });
        await render();
        const header375Deploy = container.querySelector<HTMLElement>("header")!;
        expect(header375Deploy.scrollWidth).toBeLessThanOrEqual(header375Deploy.clientWidth);
        expect(header375Deploy.getBoundingClientRect().height).toBeLessThanOrEqual(48);
        const statusLight375 = header375Deploy.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-status-light"]',
        )!;
        expect(statusLight375.getAttribute("data-status-kind")).toBe("deploying");
        await act(async () => statusLight375.click());
        const statusPopover375 = document.querySelector<HTMLElement>(
          '[data-testid="vibe-board-status-popover"]',
        )!;
        expect(statusPopover375).not.toBeNull();
        expect(statusPopover375.textContent).toContain("Deploying");
        const openDeployments375 = Array.from(
          statusPopover375.querySelectorAll<HTMLButtonElement>("button"),
        ).find((b) => b.textContent?.includes("Open deployments"))!;
        await act(async () => openDeployments375.click());
        expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("deploy");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[role="dialog"][aria-label="Release & Deploy"] button',
            )
            ?.click();
        });
        expect(
          container.querySelector('[role="dialog"][aria-label="Release & Deploy"]'),
        ).toBeNull();

        // 3. Standard phone (390px) in Paused state + Deploy failed resolves to Board held and stays single-row (<= 48px) with amber status light and indicator dot.
        await page.viewport(390, 844);
        fixture.boardResult = AsyncResult.success({
          ...snapshotWithAMinus,
          board: { ...snapshotWithAMinus.board, status: "paused" },
          items: [{ ...workingItem, status: "queued" }, untaggedItem],
          recentReleases: [failedRelease],
        });
        await render();
        const header390 = container.querySelector<HTMLElement>("header")!;
        expect(header390.scrollWidth).toBeLessThanOrEqual(header390.clientWidth);
        expect(header390.getBoundingClientRect().height).toBeLessThanOrEqual(48);
        expect(
          header390
            .querySelector('[data-testid="vibe-board-status-light"]')
            ?.getAttribute("data-status-kind"),
        ).toBe("held");
        expect(
          header390.querySelector('[data-testid="vibe-board-mobile-menu-indicator"]'),
        ).not.toBeNull();

        // 4. Large phone (430px) & very narrow phone (320px) stay single-row without horizontal overflow.
        fixture.boardResult = AsyncResult.success({
          ...snapshotWithAMinus,
          activeDeployCount: 1,
          recentReleases: [],
        });
        for (const [vw, vh] of [
          [430, 932],
          [320, 568],
        ] as const) {
          await page.viewport(vw, vh);
          await render();
          const h = container.querySelector<HTMLElement>("header")!;
          expect(h.scrollWidth).toBeLessThanOrEqual(h.clientWidth);
          expect(h.getBoundingClientRect().height).toBeLessThanOrEqual(48);
          const light = h.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-status-light"]',
          )!;
          const toggle = h.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          expect(distinctRowCenters([h.querySelector("h1")!, light, toggle])).toHaveLength(1);
          for (const el of [light, toggle]) {
            const rect = el.getBoundingClientRect();
            expect(rect.height).toBeLessThanOrEqual(30);
            expect(rect.height).toBeGreaterThanOrEqual(24);
            expect(rect.right).toBeLessThanOrEqual(h.getBoundingClientRect().right + 0.5);
          }
        }

        // 5. Desktop (1280px with normal project title): consolidated single-row primary header + summary bar without retired Auto-tag.
        fixture.projects = [
          {
            environmentId: ENV_ID,
            id: PROJECT_ID,
            title: "Acme App",
            workspaceRoot: "/Users/me/acme",
            defaultModelSelection: null,
          },
        ];
        await page.viewport(1280, 800);
        await render();
        await vi.waitFor(() => {
          const desktopHeader = container.querySelector<HTMLElement>("header")!;
          const summaryBar = container.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-bar"]',
          )!;
          const desktopStatus = desktopHeader.querySelector<HTMLElement>(
            '[data-testid="vibe-board-status-badge"]',
          )!;
          const desktopButtons = visibleButtons(desktopHeader);
          const desktopNew = desktopButtons.find((b) => b.textContent?.trim() === "New item");
          const desktopPause = desktopButtons.find(
            (b) => b.getAttribute("aria-label") === "Pause Vibe board",
          );
          const desktopRelease = desktopHeader.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-desktop-release-button"]',
          );
          expect(
            desktopHeader.querySelectorAll('[data-testid="vibe-board-desktop-release-button"]'),
          ).toHaveLength(1);
          expect(
            desktopHeader.querySelector('button[aria-label="Auto-tag untagged items"]'),
          ).toBeNull();
          expect(
            summaryBar.querySelector('button[aria-label="Auto-tag untagged items"]'),
          ).toBeNull();
          expect(desktopNew).toBeDefined();
          expect(desktopPause).toBeDefined();
          expect(desktopRelease).not.toBeNull();
          expect(desktopRelease!.textContent).not.toContain("Deploying");
          expect(desktopHeader.textContent?.match(/Deploying/g)).toHaveLength(1);
          expect(
            distinctRowCenters([
              heading,
              desktopStatus,
              desktopRelease!,
              desktopPause!,
              desktopNew!,
            ]),
          ).toHaveLength(1);
          const headingRect = heading.getBoundingClientRect();
          const statusRect = desktopStatus.getBoundingClientRect();
          expect(
            Math.abs(
              statusRect.top + statusRect.height / 2 - (headingRect.top + headingRect.height / 2),
            ),
          ).toBeLessThanOrEqual(1.5);
          expect(statusRect.left).toBeGreaterThan(headingRect.right - 1);
          expect(desktopNew!.getBoundingClientRect().left).toBeGreaterThan(statusRect.right + 40);
        });
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  it("collapses desktop model settings by default with at-a-glance summary, grouped secondary controls, and collapsed draft apply", async () => {
    const claudeUnauth: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      supportsAccountSwitch: true,
      auth: { status: "unauthenticated" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus 4.6",
          shortName: "Opus 4.6",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const codexReady: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      supportsAccountSwitch: true,
      auth: { status: "authenticated", email: "dev@example.com" },
      checkedAt: "2026-12-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          shortName: "GPT-5.4",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    fixture.configs = new Map([
      [
        ENV_ID,
        {
          providers: [codexReady, claudeUnauth],
          environment: { label: "Studio Mac" },
        },
      ],
    ]);
    const base = makeSnapshot({
      reuseChats: false,
      builder: {
        instanceId: codexReady.instanceId,
        model: "gpt-5.4",
        options: [{ id: "effort", value: "medium" }],
      },
      reviewer: {
        instanceId: claudeUnauth.instanceId,
        model: "claude-opus-4-6",
      },
    });
    fixture.boardResult = AsyncResult.success({
      ...base,
      board: {
        ...base.board,
        advisorModelSelection: {
          instanceId: codexReady.instanceId,
          model: "gpt-5.4",
          options: [{ id: "effort", value: "xhigh" }],
        },
      },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();

      // Model settings drawer is collapsed by default on desktop.
      expect(container.querySelector("#vibe-board-model-settings")).toBeNull();
      const summaryBar = container.querySelector<HTMLElement>(
        '[data-slot="vibe-board-summary-bar"]',
      )!;
      expect(summaryBar).not.toBeNull();
      const toggle = summaryBar.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-models-toggle"]',
      )!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.getAttribute("aria-controls")).toBe("vibe-board-model-settings");
      expect(toggle.textContent).toContain("Models");
      expect(toggle.textContent).toContain("GPT-5.4 (Med)");
      expect(toggle.textContent).toContain("Rev Opus 4.6");
      expect(toggle.textContent).toContain("+Advisor");
      expect(toggle.textContent).toContain("Fresh chats");
      expect(toggle.textContent).toContain("1 issue");

      // Expand settings drawer and inspect grouped secondary controls.
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const panel = container.querySelector("#vibe-board-model-settings")!;
      expect(panel).not.toBeNull();
      expect(
        panel.querySelector<HTMLElement>('[data-testid="background-limit-notice"]')?.dataset
          .environmentId,
      ).toBe(ENV_ID);
      const secondary = panel.querySelector('[data-slot="vibe-board-secondary-settings"]')!;
      expect(secondary).not.toBeNull();
      expect(secondary.querySelector('[aria-label="Ticket chat reuse mode"]')).not.toBeNull();
      expect(secondary.querySelector('button[aria-label="Manage curated tags"]')).not.toBeNull();

      // Create an unsaved role draft, then collapse via Hide -> focus returns and inline Apply appears.
      const resetBuilder = panel.querySelector<HTMLButtonElement>(
        '[aria-label="Reset Builder to project default model"]',
      )!;
      await act(async () => resetBuilder.click());
      const hideBtn = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Collapse models and board settings"]',
      )!;
      await act(async () => hideBtn.click());
      await Promise.resolve();
      expect(container.querySelector("#vibe-board-model-settings")).toBeNull();
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggle);
      expect(toggle.textContent).toContain("1 unsaved");

      const inlineApply = Array.from(summaryBar.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === "Apply",
      )!;
      expect(inlineApply).toBeDefined();
      await act(async () => inlineApply.click());
      expect(fixture.updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, modelSelection: null },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("collapses desktop tag filters by default, surfaces removable active filter chips and Clear, and handles Escape focus return", async () => {
    const highItem = {
      ...makeItem("item-high", "queued"),
      title: "High priority collision item",
      priority: "high" as const,
      itemType: "bug" as const,
      tags: ["collision", "ui"] as ReadonlyArray<VibeTag>,
    };
    const lowItem = {
      ...makeItem("item-low", "queued"),
      title: "Low priority docs item",
      priority: "low" as const,
      itemType: "chore" as const,
      tags: ["auth"] as ReadonlyArray<VibeTag>,
    };
    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    try {
      // Transitioning from an untagged board (VibeTagFilterBar early-returns null) to tagged items must not violate Rules of Hooks.
      await render();
      expect(container.querySelector('[data-testid="vibe-board-filter-toggle"]')).toBeNull();

      fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [highItem, lowItem] }));
      await render();

      // Idle collapsed state: zero filter rows below the summary bar.
      const filterToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-filter-toggle"]',
      )!;
      expect(filterToggle).not.toBeNull();
      expect(filterToggle.getAttribute("aria-expanded")).toBe("false");
      expect(filterToggle.getAttribute("aria-controls")).toBe("vibe-board-tag-filters");
      expect(container.querySelector('[data-slot="vibe-tag-filter-drawer"]')).toBeNull();
      expect(container.querySelector('[data-slot="vibe-active-tag-filters"]')).toBeNull();

      // Expand desktop filter drawer and activate two filters (priority + custom tag).
      await act(async () => filterToggle.click());
      expect(filterToggle.getAttribute("aria-expanded")).toBe("true");
      const drawer = container.querySelector<HTMLElement>('[data-slot="vibe-tag-filter-drawer"]')!;
      expect(drawer).not.toBeNull();

      const highBtn = Array.from(drawer.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("High") && btn.hasAttribute("aria-pressed"),
      )!;
      const collisionBtn = Array.from(drawer.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("collision") && btn.hasAttribute("aria-pressed"),
      )!;
      await act(async () => {
        highBtn.click();
      });
      await act(async () => {
        collisionBtn.click();
      });
      expect(filterToggle.textContent).toContain("2");
      expect(container.textContent).toContain("High priority collision item");
      expect(container.textContent).not.toContain("Low priority docs item");

      // Press Escape inside the expanded filter drawer -> collapses drawer, restores focus, shows active chips strip.
      await act(async () => {
        drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await Promise.resolve();
      expect(filterToggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(filterToggle);
      expect(container.querySelector('[data-slot="vibe-tag-filter-drawer"]')).toBeNull();

      const activeStrip = container.querySelector<HTMLElement>(
        '[data-slot="vibe-active-tag-filters"]',
      )!;
      expect(activeStrip).not.toBeNull();
      expect(activeStrip.textContent).toContain("Showing 1 of 2");
      const removeHigh = activeStrip.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove High filter"]',
      )!;
      const removeCollision = activeStrip.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove collision filter"]',
      )!;
      expect(removeHigh).not.toBeNull();
      expect(removeCollision).not.toBeNull();

      // Remove a single filter chip -> badge count updates to 1.
      await act(async () => removeHigh.click());
      expect(filterToggle.textContent).toContain("1");
      expect(activeStrip.querySelector('button[aria-label="Remove High filter"]')).toBeNull();

      // Even if the active tag disappears from all board items, the active chip remains removable/clearable.
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [lowItem] }));
      await render();
      const staleStrip = container.querySelector<HTMLElement>(
        '[data-slot="vibe-active-tag-filters"]',
      )!;
      expect(staleStrip).not.toBeNull();
      expect(
        staleStrip.querySelector('button[aria-label="Remove collision filter"]'),
      ).not.toBeNull();
      expect(staleStrip.textContent).toContain("Showing 0 of 1");

      // One-click Clear removes active filters, hides the strip, and restores focus to the Filter toggle.
      const clearBtn = Array.from(staleStrip.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Clear"),
      )!;
      await act(async () => clearBtn.click());
      await Promise.resolve();
      expect(container.querySelector('[data-slot="vibe-active-tag-filters"]')).toBeNull();
      expect(container.textContent).toContain("Low priority docs item");
      expect(document.activeElement).toBe(filterToggle);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "keeps desktop header and summary bar vertically compact when collapsed and expands settings and filters cleanly without 44px bloat",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const tags = [
        "ui",
        "ux",
        "mobile",
        "backend",
        "api",
        "auth",
        "data",
        "infra",
        "testing",
        "security",
        "release",
        "deploy",
      ] as ReadonlyArray<VibeTag>;
      const items = [
        {
          ...makeItem("dense-1", "queued"),
          priority: "blocker" as const,
          itemType: "bug" as const,
          tags: tags.slice(0, 6),
        },
        {
          ...makeItem("dense-2", "working"),
          priority: "high" as const,
          itemType: "feature" as const,
          tags: tags.slice(6),
        },
      ];
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items, reuseChats: false }));

      await page.viewport(1280, 800);
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      try {
        await render();

        const header = container.querySelector<HTMLElement>("header")!;
        const summaryBar = container.querySelector<HTMLElement>(
          '[data-slot="vibe-board-summary-bar"]',
        )!;
        const modelsToggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-models-toggle"]',
        )!;
        const filterToggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-filter-toggle"]',
        )!;

        // Collapsed desktop chrome stays very compact so the Kanban board gets almost the entire viewport.
        const combinedHeight =
          header.getBoundingClientRect().height + summaryBar.getBoundingClientRect().height;
        expect(combinedHeight).toBeLessThanOrEqual(116);
        expect(summaryBar.scrollWidth).toBeLessThanOrEqual(summaryBar.clientWidth);

        // Compact controls stay visually proportional (never bloated to 44px).
        for (const control of [modelsToggle, filterToggle]) {
          const rect = control.getBoundingClientRect();
          expect(rect.height).toBeGreaterThanOrEqual(24);
          expect(rect.height).toBeLessThanOrEqual(32);
        }

        // Expand filter drawer, activate a filter, collapse -> slim active strip stays compact.
        await act(async () => filterToggle.click());
        const drawer = container.querySelector<HTMLElement>(
          '[data-slot="vibe-tag-filter-drawer"]',
        )!;
        const uiPill = Array.from(drawer.querySelectorAll<HTMLButtonElement>("button")).find(
          (btn) => btn.textContent?.includes("ui") && btn.hasAttribute("aria-pressed"),
        )!;
        await act(async () => uiPill.click());
        await act(async () => filterToggle.click());

        const activeStrip = container.querySelector<HTMLElement>(
          '[data-slot="vibe-active-tag-filters"]',
        )!;
        expect(activeStrip.getBoundingClientRect().height).toBeLessThanOrEqual(42);
        const removeUiChip = activeStrip.querySelector<HTMLButtonElement>(
          'button[aria-label="Remove ui filter"]',
        )!;
        expect(removeUiChip.getBoundingClientRect().height).toBeLessThanOrEqual(28);

        // Expand models settings drawer and confirm compact grouped secondary settings and clean collapse.
        await act(async () => modelsToggle.click());
        const panel = container.querySelector<HTMLElement>("#vibe-board-model-settings")!;
        const secondary = panel.querySelector<HTMLElement>(
          '[data-slot="vibe-board-secondary-settings"]',
        )!;
        expect(secondary.getBoundingClientRect().height).toBeLessThanOrEqual(96);
        await act(async () => modelsToggle.click());
        expect(container.querySelector("#vibe-board-model-settings")).toBeNull();
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)("clears both reviewer warnings when Round 2 resumes", async () => {
    const { page } = await import("vite-plus/test/browser");
    await import("../../index.css");
    const container = document.createElement("div");
    container.style.height = "100dvh";
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    const originalDark = document.documentElement.classList.contains("dark");
    try {
      for (const width of [390, 1280]) {
        await page.viewport(width, 820);
        document.documentElement.classList.toggle("dark", width === 390);
        for (const [message, sentence] of [
          [
            "The reviewer hit a usage or credit limit. Check the account limits or switch accounts. Then choose Retry now.",
            "The Reviewer reached its usage limit, so switch its model or account.",
          ],
          [
            "The reviewer is waiting for authentication. Sign in to the selected provider account. Then choose Retry now.",
            "The Reviewer is signed out, so sign in to its account or switch its model, then retry.",
          ],
          [
            "Reviewer startup retries were exhausted. Check provider availability or change the reviewer model. Then choose Retry now.",
            "The Reviewer could not start, so retry, or switch its model if it happens again.",
          ],
        ] as const) {
          for (const paused of [true, false]) {
            const item: VibeItem = {
              ...makeItem("round-two", paused ? "needs-you" : "reviewing"),
              title: "Verify saved preferences",
              reviewRound: 2,
              attention: paused
                ? { kind: "dispatch-failed", message, at: "2026-12-13T12:00:00.000Z" }
                : null,
            };
            fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [item] }));
            await render();
            if (width < 768) {
              const tab = Array.from(
                container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
              ).find(
                (btn) =>
                  btn.firstElementChild?.textContent === (paused ? "Needs you" : "In review"),
              );
              expect(tab).toBeDefined();
              await act(async () => tab!.click());
            }
            const banner = container.querySelector('[role="status"][aria-label="Board attention"]');
            const card = container.querySelector<HTMLButtonElement>("#vibe-item-card-round-two");
            expect(card?.textContent).toContain(item.title);
            expect(card?.getBoundingClientRect().width).toBeGreaterThan(0);
            if (paused) {
              expect(banner?.textContent).toContain(sentence);
              expect(card?.textContent).toContain(sentence);
            } else {
              expect(banner).toBeNull();
              expect(container.textContent).not.toContain(sentence);
            }
          }
        }
      }
    } finally {
      document.documentElement.classList.toggle("dark", originalDark);
      await unmount();
      container.remove();
    }
  });

  it("consolidates queue-hold, attention, and ready-to-release banners in one severity-ordered region below model settings", async () => {
    const priorityBlocker: VibeItem = {
      ...makeItem("blocker-1", "working"),
      title: "Fix priority merge conflict",
      mergePriority: true,
    };
    const attentionItem: VibeItem = {
      ...makeItem("attention-1", "needs-you"),
      title: "Handle reviewer edit decision",
      attention: {
        kind: "reviewer-edited",
        message:
          "The reviewer changed files it was only meant to read, so its grades were thrown away.",
        at: "2026-12-10T11:05:00.000Z",
      },
    };
    const readyItem: VibeItem = {
      ...makeItem("ready-1", "ready-to-release"),
      title: "Ship consolidated status bar",
      workspaceKind: "worktree",
      repositoryRoot: "/Users/me/acme",
    };

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    try {
      // No active banners -> no empty alerts landmark rendered.
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));
      await render();
      expect(container.querySelector('[data-testid="vibe-board-alerts"]')).toBeNull();

      // Queue hold + attention + ready-to-release all active simultaneously.
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({
          usesWorktrees: true,
          releaseApproval: "manual",
          items: [priorityBlocker, attentionItem, readyItem],
        }),
        repositoryRoot: "/Users/me/acme",
      });
      await render();

      const assertConsolidatedStack = (anchorBeforeAlerts: Element) => {
        const alertsRegion = container.querySelector<HTMLElement>(
          'section[aria-label="Board alerts"][data-slot="vibe-board-alerts"][data-testid="vibe-board-alerts"]',
        );
        expect(alertsRegion).not.toBeNull();

        // All board alerts sit below the summary bar / model settings drawer, never split above it.
        expect(
          anchorBeforeAlerts.compareDocumentPosition(alertsRegion!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();

        const holdBanner = alertsRegion!.querySelector<HTMLElement>(
          '[data-testid="vibe-queue-hold-banner"]',
        );
        const attentionBanner = alertsRegion!.querySelector<HTMLElement>(
          '[data-testid="vibe-board-attention-banner"]',
        );
        const releaseBanner = alertsRegion!.querySelector<HTMLElement>(
          '[data-testid="vibe-board-release-banner"]',
        );
        expect(holdBanner).not.toBeNull();
        expect(attentionBanner).not.toBeNull();
        expect(releaseBanner).not.toBeNull();

        // Direct contiguous children in severity order: queue-hold -> attention -> ready-to-release.
        expect(Array.from(alertsRegion!.children)).toEqual([
          holdBanner,
          attentionBanner,
          releaseBanner,
        ]);

        // Preserved ARIA roles, labels, and copy.
        const holdStatus = holdBanner!.querySelector('[role="status"][aria-label="Queue hold"]');
        expect(holdStatus?.textContent).toContain(
          "Priority merge blocker · Fix priority merge conflict",
        );
        const attentionStatus = attentionBanner!.querySelector(
          '[role="status"][aria-label="Board attention"]',
        );
        expect(attentionStatus?.textContent).toContain(
          "Files changed during the review, so look at them and decide whether to go on.",
        );
        expect(attentionStatus?.textContent).toContain("Handle reviewer edit decision");
        const releaseStatus = releaseBanner!.querySelector(
          '[role="status"][aria-label="Ready to merge"]',
        );
        expect(releaseStatus?.textContent).toContain("Passed review and ready to merge.");
        expect(releaseStatus?.textContent).toContain("Ship consolidated status bar");
      };

      const summaryBar = container.querySelector('[data-slot="vibe-board-summary-bar"]')!;
      expect(container.querySelector("#vibe-board-model-settings")).toBeNull();
      assertConsolidatedStack(summaryBar);

      // Expanding #vibe-board-model-settings keeps every alert banner together directly below it.
      const modelsToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-models-toggle"]',
      )!;
      await act(async () => modelsToggle.click());
      const modelSettings = container.querySelector("#vibe-board-model-settings")!;
      expect(modelSettings).not.toBeNull();
      assertConsolidatedStack(modelSettings);

      // Verify interactive actions inside the consolidated banners.
      const openBlockerButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="vibe-queue-hold-banner"] button',
        ),
      ).find((button) => button.textContent?.trim() === "Open blocker");
      expect(openBlockerButton).toBeDefined();
      await act(async () => openBlockerButton!.click());
      expect(
        container.querySelector('[role="dialog"][aria-label="Item details"]')?.textContent,
      ).toContain("Fix priority merge conflict");

      const inspectItemButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="vibe-board-attention-banner"] button',
        ),
      ).find((button) => button.textContent?.trim() === "Inspect item");
      expect(inspectItemButton).toBeDefined();
      await act(async () => inspectItemButton!.click());
      expect(
        container.querySelector('[role="dialog"][aria-label="Item details"]')?.textContent,
      ).toContain("Handle reviewer edit decision");

      const reviewChangesButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="vibe-board-release-banner"] button',
        ),
      ).find((button) => button.textContent?.trim() === "Review changes");
      expect(reviewChangesButton).toBeDefined();
      await act(async () => reviewChangesButton!.click());
      expect(container.querySelector('[data-testid="release-tab"]')?.textContent).toBe("current");
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "stacks consolidated board alert banners contiguously without double borders or overflow on desktop and mobile",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const priorityBlocker: VibeItem = {
        ...makeItem("geo-blocker", "working"),
        title: "Resolve release blocker in shared pipeline",
        mergePriority: true,
      };
      const attentionItem: VibeItem = {
        ...makeItem("geo-attention", "needs-you"),
        title: "Verify reviewer file edits",
        attention: {
          kind: "reviewer-edited",
          message:
            "The reviewer changed files it was only meant to read, so its grades were thrown away.",
          at: "2026-12-10T11:05:00.000Z",
        },
      };
      const readyItem: VibeItem = {
        ...makeItem("geo-ready", "ready-to-release"),
        title: "Release consolidated banners",
        workspaceKind: "worktree",
        repositoryRoot: "/Users/me/acme",
      };
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({
          usesWorktrees: true,
          releaseApproval: "manual",
          items: [priorityBlocker, attentionItem, readyItem],
        }),
        repositoryRoot: "/Users/me/acme",
      });

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      const assertStackGeometry = (aboveElement: Element) => {
        const alertsRegion = container.querySelector<HTMLElement>(
          '[data-testid="vibe-board-alerts"]',
        )!;
        const holdBanner = alertsRegion.querySelector<HTMLElement>(
          '[data-testid="vibe-queue-hold-banner"]',
        )!;
        const attentionBanner = alertsRegion.querySelector<HTMLElement>(
          '[data-testid="vibe-board-attention-banner"]',
        )!;
        const releaseBanner = alertsRegion.querySelector<HTMLElement>(
          '[data-testid="vibe-board-release-banner"]',
        )!;

        const aboveRect = aboveElement.getBoundingClientRect();
        const alertsRect = alertsRegion.getBoundingClientRect();
        const holdRect = holdBanner.getBoundingClientRect();
        const attentionRect = attentionBanner.getBoundingClientRect();
        const releaseRect = releaseBanner.getBoundingClientRect();

        // Unified stack sits directly below the header/settings anchor and banners touch cleanly.
        expect(Math.abs(alertsRect.top - aboveRect.bottom)).toBeLessThanOrEqual(1);
        expect(Math.abs(holdRect.top - alertsRect.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(attentionRect.top - holdRect.bottom)).toBeLessThanOrEqual(1);
        expect(Math.abs(releaseRect.top - attentionRect.bottom)).toBeLessThanOrEqual(1);

        // No double borders: outer region has no borders; each banner only renders a bottom divider.
        const regionStyle = getComputedStyle(alertsRegion);
        expect(regionStyle.borderTopWidth).toBe("0px");
        expect(regionStyle.borderBottomWidth).toBe("0px");
        for (const banner of [holdBanner, attentionBanner, releaseBanner]) {
          const style = getComputedStyle(banner);
          expect(style.borderTopWidth).toBe("0px");
          expect(style.borderBottomWidth).toBe("1px");
          expect(banner.scrollWidth).toBeLessThanOrEqual(banner.clientWidth + 1);
        }

        // Action buttons stay compact and proportional (never bloated to 44px).
        const actionButtons = Array.from(
          alertsRegion.querySelectorAll<HTMLButtonElement>("button"),
        );
        expect(actionButtons.length).toBeGreaterThanOrEqual(4);
        for (const button of actionButtons) {
          const rect = button.getBoundingClientRect();
          expect(rect.height).toBeGreaterThanOrEqual(20);
          expect(rect.height).toBeLessThanOrEqual(36);
        }
      };

      try {
        // Desktop viewport: collapsed and expanded model settings drawer.
        await page.viewport(1280, 800);
        await render();
        const summaryBar = container.querySelector('[data-slot="vibe-board-summary-bar"]')!;
        assertStackGeometry(summaryBar);

        const desktopModelsToggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-models-toggle"]',
        )!;
        await act(async () => desktopModelsToggle.click());
        const desktopSettings = container.querySelector("#vibe-board-model-settings")!;
        assertStackGeometry(desktopSettings);
        await act(async () => desktopModelsToggle.click());

        // Narrow mobile viewport: collapsed single-row header and expanded model settings drawer via three-dots menu.
        await page.viewport(375, 812);
        await render();
        const header = container.querySelector("header")!;
        assertStackGeometry(header);

        const mobileMenuToggle = header.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-mobile-menu-toggle"]',
        )!;
        await act(async () => mobileMenuToggle.click());
        const mobileModelsToggle = document.querySelector<HTMLButtonElement>(
          '#vibe-board-mobile-menu button[aria-label="Models and board settings"]',
        )!;
        await act(async () => mobileModelsToggle.click());
        // On phones the open settings panel replaces everything below it, alerts included.
        expect(container.querySelector("#vibe-board-model-settings")).not.toBeNull();
        expect(
          container
            .querySelector<HTMLElement>('[data-testid="vibe-board-alerts"]')!
            .checkVisibility(),
        ).toBe(false);
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>(
              'button[aria-label="Collapse models and board settings"]',
            )!
            .click(),
        );
        assertStackGeometry(header);
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "gives every top strip the same type, action, icon and padding sizes at phone and desktop widths",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const capture = import.meta.env.VITE_CAPTURE_BOARD_STRIPS as string | undefined;
      const pausedThreadId = "thread-strip-paused" as ThreadId;
      const attentionItem: VibeItem = {
        ...makeItem("strip-attention", "needs-you"),
        title: "Keep the search panel open while the results refresh in the background",
        attention: {
          kind: "reviewer-edited",
          message:
            "The reviewer changed files it was only meant to read, so its grades were thrown away.",
          at: "2026-12-10T11:05:00.000Z",
        },
      };
      const readyItem: VibeItem = {
        ...makeItem("strip-ready", "ready-to-release"),
        title: "Remember the last opened project and restore its scroll position after a restart",
        workspaceKind: "worktree",
        repositoryRoot: "/Users/me/acme",
      };
      const pausedItem: VibeItem = {
        ...makeItem("strip-paused", "queued"),
        title: "Paused feature",
        workerThreadId: pausedThreadId,
      };
      const runningBlocker: VibeItem = {
        ...stoppedPriorityMerge(),
        status: "working",
        attention: null,
        mergeResolution: null,
        title: "Invoice export: keep every line item in order when a report spans several pages",
      };
      const boardWith = (blocker: VibeItem) => ({
        ...makeSnapshot({
          usesWorktrees: true,
          releaseApproval: "manual",
          items: [blocker, attentionItem, readyItem, pausedItem],
          steering: {
            active: true,
            threadId: `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:strips` as ThreadId,
            startedAt: "2026-12-10T12:00:00.000Z" as IsoDateTime,
            promptSummary:
              "Clean up tickets that are out of date, then put the urgent fixes at the top of the queue",
          },
        }),
        repositoryRoot: "/Users/me/acme",
        schedulerStall: {
          since: "2026-12-10T08:03:25.000Z",
          phase: "item" as const,
          itemId: blocker.itemId,
          itemStatus: "working" as const,
        },
      });
      const scenes = {
        // Chat links and the interrupt release beside "Open blocker".
        running: {
          ...boardWith(runningBlocker),
          pendingInterrupts: true,
          interruptStopUnconfirmed: true,
          unconfirmedInterruptThreadIds: [pausedThreadId],
        },
        // The stop reason and every hold decision.
        stopped: boardWith(stoppedPriorityMerge()),
      };

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const wasDark = document.documentElement.classList.contains("dark");
      const hadNoTransitions = document.documentElement.classList.contains("no-transitions");
      document.documentElement.classList.add("no-transitions");
      const { render, unmount } = renderBoard(container);
      const strip = (testId: string) =>
        container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
      const distinct = <T,>(values: ReadonlyArray<T>) => [...new Set(values)];

      try {
        for (const [scene, snapshot] of Object.entries(scenes)) {
          fixture.boardResult = AsyncResult.success(snapshot);
          for (const width of [1280, 430, 375, 320]) {
            await act(async () => page.viewport(width, 700));
            await render();
            for (const theme of ["light", "dark"]) {
              document.documentElement.classList.toggle("dark", theme === "dark");
              if (capture) {
                await page.screenshot({
                  path: `../../../../../.solla-cache/board-strips/${capture}/${scene}-${width}-${theme}.png`,
                });
              }
            }

            const strips = [
              strip("vibe-board-steering-strip"),
              strip("vibe-scheduler-stall-banner"),
              strip("vibe-queue-hold-banner"),
              strip("vibe-board-attention-banner"),
              strip("vibe-board-release-banner"),
            ];
            const where = `${scene} at ${width}px`;
            const parts = (slot: string) =>
              strips.flatMap((el) => [
                ...el.querySelectorAll<HTMLElement>(`[data-slot="vibe-board-strip-${slot}"]`),
              ]);

            // One padding, and nothing pushed past the edge of the strip.
            expect(distinct(strips.map((el) => getComputedStyle(el).padding)), where).toEqual([
              width >= 768 ? "6px 20px" : "6px 12px",
            ]);
            for (const el of strips) {
              expect(el.scrollWidth, where).toBeLessThanOrEqual(el.clientWidth + 1);
            }

            // One type size. Weight, not size, separates the title from its detail.
            expect(parts("title"), where).toHaveLength(5);
            expect(parts("detail"), where).toHaveLength(5);
            for (const text of [...parts("title"), ...parts("detail")]) {
              const style = getComputedStyle(text);
              expect([style.fontSize, style.lineHeight], where).toEqual(["12px", "16px"]);
              expect(text.getBoundingClientRect().width, where).toBeGreaterThan(40);
            }
            expect(distinct(parts("title").map((el) => getComputedStyle(el).fontWeight))).toEqual([
              "600",
            ]);

            // Leading icons are one size, share a left edge and sit on the title's first line.
            const icons = strips.map((el) => el.querySelector("svg")!.getBoundingClientRect());
            expect(distinct(icons.map((box) => `${box.width}x${box.height}`)), where).toEqual([
              "16x16",
            ]);
            expect(distinct(icons.map((box) => box.left)), where).toHaveLength(1);
            for (const [index, title] of parts("title").entries()) {
              expect(
                Math.abs(title.getBoundingClientRect().top - icons[index]!.top),
                where,
              ).toBeLessThanOrEqual(1);
            }

            // Actions are one compact size and end on the same right edge.
            const groups = parts("actions");
            expect(groups, where).toHaveLength(4);
            expect(
              distinct(groups.map((el) => Math.round(el.getBoundingClientRect().right))),
              where,
            ).toHaveLength(1);
            for (const control of groups.flatMap((el) => [
              ...el.querySelectorAll<HTMLElement>("a, button"),
            ])) {
              const label = `${control.textContent} in ${where}`;
              expect(control.getBoundingClientRect().height, label).toBe(width >= 640 ? 24 : 28);
              expect(getComputedStyle(control).fontSize, label).toBe("12px");
              for (const icon of control.querySelectorAll("svg")) {
                expect(icon.getBoundingClientRect().width, label).toBe(12);
              }
            }

            // Chat links stay links, at the strip's text size and in line with the title.
            const chats = container.querySelector<HTMLElement>('[aria-label="Interrupted chats"]');
            expect(chats !== null, where).toBe(scene === "running");
            if (chats) {
              for (const el of chats.children) {
                expect(getComputedStyle(el).fontSize, where).toBe("12px");
              }
              expect(chats.firstElementChild!.getBoundingClientRect().left, where).toBe(
                parts("title")[2]!.getBoundingClientRect().left,
              );
            }

            // Severity still reads from color: blue, red, red, amber, green.
            const colors = strips.map((el) => getComputedStyle(el).backgroundColor);
            expect(colors[1], where).toBe(colors[2]);
            expect(distinct(colors), where).toHaveLength(4);
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", wasDark);
        document.documentElement.classList.toggle("no-transitions", hadNoTransitions);
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "opens phone models & settings full height below the header with a pinned Hide bar and restores the board",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const queued = Array.from({ length: 12 }, (_, index) => ({
        ...makeItem(`full-${index}`, "queued"),
        position: index,
      }));
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items: queued }));

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const settingsPanel = () =>
        container.querySelector<HTMLElement>("#vibe-board-model-settings");
      const columnTabs = () =>
        container.querySelector<HTMLElement>('[role="tablist"][aria-label="Board columns"]')!;
      const firstCard = () =>
        Array.from(container.querySelectorAll<HTMLElement>("button")).find((button) =>
          button.textContent?.startsWith("Item full-0"),
        )!;

      try {
        await page.viewport(375, 812);
        await render();
        const scrollport = container.querySelector<HTMLElement>(boardScrollportSelector)!;
        const header = container.querySelector<HTMLElement>("header")!;
        expect(scrollport.scrollHeight).toBeGreaterThan(scrollport.clientHeight);
        scrollport.scrollTop = 240;
        const savedTop = scrollport.scrollTop;
        expect(savedTop).toBeGreaterThan(0);

        const menuToggle = header.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-mobile-menu-toggle"]',
        )!;
        await act(async () => menuToggle.click());
        await act(async () =>
          document
            .querySelector<HTMLButtonElement>(
              '#vibe-board-mobile-menu button[aria-label="Models and board settings"]',
            )!
            .click(),
        );

        // The panel fills from the header to the bottom of the scrollport, and is the only scroller.
        const panel = settingsPanel()!;
        expect(panel.getAttribute("role")).toBe("region");
        expect(panel.getAttribute("aria-labelledby")).toBeTruthy();
        const panelRect = panel.getBoundingClientRect();
        expect(Math.abs(panelRect.top - header.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
          1,
        );
        expect(
          Math.abs(panelRect.bottom - scrollport.getBoundingClientRect().bottom),
        ).toBeLessThanOrEqual(1);
        expect(scrollport.scrollHeight).toBeLessThanOrEqual(scrollport.clientHeight + 1);
        expect(columnTabs().checkVisibility()).toBe(false);
        expect(firstCard().checkVisibility()).toBe(false);
        expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);

        // Hide stays pinned and tappable at the top, middle and bottom of the panel's scroll range.
        const bar = panel.querySelector<HTMLElement>('[data-slot="vibe-board-settings-bar"]')!;
        expect(bar.parentElement).toBe(panel);
        const hideButton = bar.querySelector<HTMLButtonElement>(
          'button[aria-label="Collapse models and board settings"]',
        )!;
        // The board menu anchors over the same corner; let its exit finish before hit-testing.
        await expect
          .poll(
            () =>
              document
                .querySelector<HTMLElement>('[data-slot="vibe-board-mobile-menu"]')
                ?.checkVisibility() ?? false,
          )
          .toBe(false);
        const maxScroll = panel.scrollHeight - panel.clientHeight;
        for (const top of [0, maxScroll / 2, maxScroll]) {
          panel.scrollTop = top;
          const visible = panel.getBoundingClientRect();
          const rect = hideButton.getBoundingClientRect();
          expect(rect.top, `scrollTop ${top}`).toBeGreaterThanOrEqual(visible.top - 1);
          expect(rect.bottom, `scrollTop ${top}`).toBeLessThanOrEqual(visible.bottom + 1);
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          expect(hideButton.contains(hit), `scrollTop ${top}`).toBe(true);
        }

        // It reads as a compact real button: label, chevron, no 44px inflation.
        const hideRect = hideButton.getBoundingClientRect();
        expect(hideRect.height).toBeGreaterThanOrEqual(20);
        expect(hideRect.height).toBeLessThanOrEqual(36);
        expect(hideButton.textContent?.trim()).toBe("Hide");
        expect(hideButton.querySelector("svg")).not.toBeNull();

        // Hiding brings the lanes back where they were and returns focus to the menu toggle.
        await act(async () => hideButton.click());
        await Promise.resolve();
        expect(settingsPanel()).toBeNull();
        expect(columnTabs().checkVisibility()).toBe(true);
        expect(Math.abs(scrollport.scrollTop - savedTop)).toBeLessThanOrEqual(1);
        expect(document.activeElement).toBe(menuToggle);

        // Desktop keeps the capped drawer beside the lanes, without the phone bar.
        await page.viewport(1280, 800);
        await render();
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')!
            .click(),
        );
        const desktopPanel = settingsPanel()!;
        expect(desktopPanel.querySelector('[data-slot="vibe-board-settings-bar"]')).toBeNull();
        expect(getComputedStyle(desktopPanel).maxHeight).not.toBe("none");
        expect(firstCard().checkVisibility()).toBe(true);
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  it("redraws only the cards a board update touches, in the queue and the shipped archive", async () => {
    const noteFor = (noteId: string, itemId: string, text: string) =>
      ({
        noteId: noteId as VibeNoteId,
        itemId: itemId as VibeItemId,
        projectId: PROJECT_ID,
        kind: "progress",
        text,
        createdAt: "2026-12-10T11:00:00.000Z",
      }) as unknown as VibeNote;
    const active = makeItem("active", "working");
    // Both slots are taken, so every queued card also carries the list of items it could replace.
    const reviewing = makeItem("reviewing", "reviewing");
    const queued = Array.from({ length: 50 }, (_, index) => ({
      ...makeItem(`queued-${index}`, "queued"),
      position: index,
    }));
    const shipped = Array.from({ length: 50 }, (_, index) => makeItem(`shipped-${index}`, "done"));
    const notes = [noteFor("n1", "queued-3", "Queued note"), noteFor("n2", "shipped-3", "Done")];
    const first = makeSnapshot({
      items: [active, reviewing, ...queued, ...shipped],
      notes,
      usesWorktrees: true,
    });
    fixture.boardResult = AsyncResult.success(first);
    const container = document.createElement("div");
    document.body.append(container);
    const board = renderBoard(container);
    const cardIds = (prefix: string) =>
      container.querySelectorAll(`[id^="vibe-item-card-${prefix}-"]`).length;
    try {
      await board.render();
      expect(cardIds("queued")).toBe(20);
      await act(async () =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent?.startsWith("Merged archive (50)"))!
          .click(),
      );
      expect(cardIds("shipped")).toBe(20);

      // An update as it arrives while an agent works: new board object, one changed item, one note.
      fixture.redrawnCards.length = 0;
      fixture.boardResult = AsyncResult.success({
        ...first,
        board: { ...first.board, tagStyles: {} },
        items: first.items.map((item) =>
          item === active ? { ...item, updatedAt: "2026-12-10T11:30:00.000Z" } : item,
        ),
        notes: [...notes, noteFor("n3", "active", "Still going")],
      });
      await board.render();
      expect(new Set(fixture.redrawnCards)).toContain("active");
      expect(fixture.redrawnCards.filter((itemId) => /^(queued|shipped)-/.test(itemId))).toEqual(
        [],
      );

      // Changes to the cards themselves still show.
      fixture.redrawnCards.length = 0;
      fixture.boardResult = AsyncResult.success({
        ...first,
        items: first.items.map((item) =>
          item.itemId === "queued-7" || item.itemId === "shipped-7"
            ? { ...item, title: `Renamed ${item.itemId}` }
            : item,
        ),
        notes: [...notes, noteFor("n4", "queued-9", "A new note")],
      });
      await board.render();
      expect(container.textContent).toContain("Renamed queued-7");
      expect(container.textContent).toContain("Renamed shipped-7");
      expect(container.textContent).toContain("A new note");
      expect(
        new Set(fixture.redrawnCards.filter((itemId) => /^(queued|shipped)-/.test(itemId))),
      ).toEqual(new Set(["queued-7", "queued-9", "shipped-7"]));
    } finally {
      await board.unmount();
      container.remove();
    }
  });

  describe("long lanes", () => {
    /** `Date.now` follows the fixture, and the board's own clock ticks when the test says so. */
    async function passTime(minutes: number) {
      fixture.nowMs += minutes * 60_000;
      await act(async () => vi.advanceTimersByTime(30_000));
    }
    const note = (itemId: string, over: Partial<VibeNote> = {}) =>
      ({
        noteId: `note-${itemId}` as VibeNoteId,
        itemId: itemId as VibeItemId,
        projectId: PROJECT_ID,
        kind: "progress",
        text: "Reading the code",
        createdAt: "2026-12-10T11:00:00.000Z",
        ...over,
      }) as unknown as VibeNote;
    const release = (releaseId: string, over: Partial<VibeReleaseHistoryEntry> = {}) =>
      ({
        releaseId,
        status: "shipped",
        releaseVersion: releaseId,
        itemIds: [],
        createdAt: "2026-12-10T10:00:00.000Z",
        shippedAt: "2026-12-10T10:00:00.000Z",
        deployStatus: null,
        deployThreadId: null,
        ...over,
      }) as unknown as VibeReleaseHistoryEntry;
    const openBoard = async () => {
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const board = renderBoard(container);
      await board.render();
      return {
        container,
        render: board.render,
        close: async () => {
          await board.unmount();
          container.remove();
        },
      };
    };
    const card = (container: HTMLElement, itemId: string) =>
      container.querySelector<HTMLElement>(`#vibe-item-card-${itemId}`);
    const cardsIn = (container: HTMLElement, prefix: string) =>
      [...container.querySelectorAll<HTMLElement>(`[id^="vibe-item-card-${prefix}-"]`)].map(
        (element) => element.id.slice("vibe-item-card-".length),
      );
    const openLane = (container: HTMLElement, label: string) =>
      act(async () =>
        [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Board columns"] button')]
          .find((tab) => tab.firstElementChild?.textContent === label)!
          .click(),
      );
    const mockPhoneWidth = () => {
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(max-width: 767px)"
          ? {
              ...matchMedia(query),
              matches: true,
              addEventListener: () => {},
              removeEventListener: () => {},
            }
          : matchMedia(query),
      );
    };

    it("lets the clock redraw only the cards that show a time, and keeps those times right", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const at = (minutes: number) =>
        new Date(fixture.nowMs + minutes * 60_000).toISOString() as IsoDateTime;
      const plain = [
        ...Array.from({ length: 10 }, (_, index) => makeItem(`plain-${index}`, "queued")),
        // It worked once, but its card says nothing about when.
        { ...makeItem("plain-requeued", "queued"), lastWorkerActivityAt: at(-5) },
        { ...makeItem("plain-staged", "done"), lastWorkerActivityAt: at(-5) },
      ];
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [
            ...plain,
            {
              ...makeItem("scheduled", "queued"),
              schedule: { kind: "once" as const, runAt: at(10) },
              nextRunAt: at(10),
            },
            {
              ...makeItem("active", "working"),
              workerActivityState: "running",
              lastWorkerActivityAt: at(-1),
            },
            {
              ...makeItem("interrupted", "working"),
              workerActivityState: "retrying",
              consecutiveInterruptCount: 3,
              lastWorkerActivityAt: at(-4),
            },
          ],
          notes: [note("plain-1")],
        }),
      );
      const board = await openBoard();
      const textOf = (itemId: string) => card(board.container, itemId)!.textContent;
      try {
        expect(textOf("active")).toContain("Active 1m ago");
        expect(textOf("interrupted")).toContain("Interrupted 3x, last 4m ago");
        const schedule = textOf("scheduled");

        fixture.redrawnCards.length = 0;
        await passTime(3);
        expect(textOf("active")).toContain("Active 4m ago");
        expect(textOf("interrupted")).toContain("Interrupted 3x, last 7m ago");
        expect(textOf("scheduled")).not.toBe(schedule);
        expect(new Set(fixture.redrawnCards)).toEqual(
          new Set(["active", "scheduled", "interrupted"]),
        );

        await passTime(10);
        expect(textOf("scheduled")).toContain("Due now");
      } finally {
        await board.close();
        vi.useRealTimers();
      }
    });

    it("redraws only a release's own cards when that release changes", async () => {
      const items = Array.from({ length: 12 }, (_, index) => makeItem(`staged-${index}`, "done"));
      const other = release("v1", { itemIds: ["staged-1" as VibeItemId] });
      const deploying = release("v2", { itemIds: ["staged-4" as VibeItemId] });
      const first = makeSnapshot({ items, recentReleases: [deploying, other] });
      fixture.boardResult = AsyncResult.success(first);
      const board = await openBoard();
      try {
        fixture.redrawnCards.length = 0;
        fixture.boardResult = AsyncResult.success({
          ...first,
          recentReleases: [
            {
              ...deploying,
              deployStatus: "running",
              deployThreadId: "thread-deploy" as ThreadId,
            } as VibeReleaseHistoryEntry,
            other,
          ],
        });
        await board.render();
        expect(new Set(fixture.redrawnCards)).toEqual(new Set(["staged-4"]));
        expect(card(board.container, "staged-4")!.closest("[data-item-id]")!.innerHTML).toContain(
          "thread-deploy",
        );
      } finally {
        await board.close();
      }
    });

    it("mounts only the open lane's cards on a phone, and keeps an unsent message elsewhere", async () => {
      mockPhoneWidth();
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [
            ...Array.from({ length: 150 }, (_, index) => ({
              ...makeItem(`queue-${index}`, "queued"),
              position: index,
            })),
            ...Array.from({ length: 150 }, (_, index) => makeItem(`staged-${index}`, "done")),
            makeItem("work-1", "working"),
            makeItem("review-1", "reviewing"),
            makeItem("stuck-1", "needs-you"),
          ],
        }),
      );
      const board = await openBoard();
      const { container } = board;
      const lanes = () =>
        Object.fromEntries(
          ["queue", "staged", "work", "review", "stuck"].map((lane) => [
            lane,
            cardsIn(container, lane).length,
          ]),
        );
      const none = { queue: 0, staged: 0, work: 0, review: 0, stuck: 0 };
      try {
        expect(lanes()).toEqual({ ...none, queue: 20 });
        for (const [label, lane, count] of [
          ["Staged", "staged", 20],
          ["In progress", "work", 1],
          ["In review", "review", 1],
          ["Needs you", "stuck", 1],
          ["Queue", "queue", 20],
        ] as const) {
          await openLane(container, label);
          expect(lanes(), label).toEqual({ ...none, [lane]: count });
          // Each tab still names a panel that exists.
          for (const tab of container.querySelectorAll('[aria-label="Board columns"] button')) {
            expect(document.getElementById(tab.getAttribute("aria-controls")!)).not.toBeNull();
          }
        }

        await act(async () =>
          container.querySelector<HTMLElement>('[aria-label="Steer Item queue-3"]')!.click(),
        );
        const message = () =>
          container.querySelector<HTMLTextAreaElement>(
            '[aria-label="Steering instruction for Item queue-3"]',
          );
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
            message(),
            "Use the shared header",
          );
          message()!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await openLane(container, "Staged");
        expect(cardsIn(container, "queue")).toEqual(["queue-3"]);
        await openLane(container, "Queue");
        expect(cardsIn(container, "queue")).toHaveLength(20);
        expect(message()?.value).toBe("Use the shared header");

        // Sent and confirmed, the card is like any other again.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await act(async () => message()!.form!.requestSubmit());
        expect(message()).toBeNull();
        await act(async () => vi.advanceTimersByTime(4_000));
        await openLane(container, "Staged");
        expect(cardsIn(container, "queue")).toEqual([]);
      } finally {
        vi.useRealTimers();
        await board.close();
      }
    });

    it("moves a card within a lane that shows only part of it, by the whole lane's order", async () => {
      const items = Array.from({ length: 150 }, (_, index) => ({
        ...makeItem(`queue-${index}`, "queued"),
        position: index,
      }));
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items }));
      const board = await openBoard();
      const menuEntry = async (itemId: string, label: string) => {
        await act(async () =>
          board.container
            .querySelector<HTMLElement>(`[aria-label="Reorder or move Item ${itemId}"]`)!
            .click(),
        );
        return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (entry) => entry.textContent === label,
        )!;
      };
      try {
        // The last mounted card is not the lane's last.
        const down = await menuEntry("queue-19", "Move down");
        expect(down.hasAttribute("data-disabled")).toBe(false);
        await act(async () => down.click());
        expect(fixture.moveItem).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { itemId: "queue-19", beforeItemId: "queue-21" },
        });
        const bottom = await menuEntry("queue-2", "Move to bottom");
        await act(async () => bottom.click());
        expect(fixture.moveItem).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { itemId: "queue-2", beforeItemId: null },
        });
        // It was the last card used, so the focus still has somewhere to be.
        expect(card(board.container, "queue-2")).not.toBeNull();
      } finally {
        await board.close();
      }
    });

    describe("in a browser", () => {
      const words = "Keep the shared header readable while a long list of tickets loads".split(" ");
      /** Titles and descriptions of every length, so no two neighbors are equally tall. */
      const varied = (prefix: string, status: VibeItem["status"], count: number) =>
        Array.from({ length: count }, (_, index) => ({
          ...makeItem(`${prefix}-${index}`, status),
          title: `Ticket ${index} ${words.slice(0, (index * 5) % 13).join(" ")}`,
          description: index % 3 === 0 ? "" : words.slice(0, 4 + ((index * 7) % 9)).join(" "),
          tags: (index % 4 === 0 ? ["ui", "polish"] : []) as unknown as ReadonlyArray<VibeTag>,
          position: index,
        }));
      const setup = async (width: number, height = 800) => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await act(async () => page.viewport(width, height));
        return page;
      };
      const frames = () =>
        act(async () => {
          for (let frame = 0; frame < 2; frame += 1) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
        });
      const rowsOf = (container: HTMLElement, prefix: string) => [
        ...container.querySelectorAll<HTMLElement>(`[data-item-id^="${prefix}-"]`),
      ];
      const scrollerOf = (row: HTMLElement) =>
        innerWidth < 768
          ? row.closest<HTMLElement>(boardScrollportSelector)!
          : row.closest<HTMLElement>('[class~="md:overflow-y-auto"]')!;

      defineTest.runIf(inBrowser).each([320, 375, 430, 1280])(
        "mounts as much for 300 tickets as for 60, with cards on screen everywhere, at %i px",
        async (width) => {
          await setup(width);
          const show = (count: number) => {
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({
                usesWorktrees: true,
                items: [
                  ...varied("queue", "queued", count),
                  ...varied("staged", "ready-to-release", count),
                  ...varied("shipped", "done", count),
                  ...varied("cancelled", "needs-you", count).map((item) => ({
                    ...item,
                    attention: {
                      kind: "reviewer-edit-cancelled" as const,
                      message: "Cancelled",
                      at: "2026-12-10T11:05:00.000Z",
                    },
                  })),
                ],
              }),
            );
          };
          show(60);
          const board = await openBoard();
          const { container } = board;
          /** Scrolls the lane that holds `prefix` through its length, and returns its peak size. */
          const survey = async (prefix: string, gap: number) => {
            let nodes = 0;
            for (const share of [0, 0.3, 0.5, 0.8, 1]) {
              const row = rowsOf(container, prefix)[0]!;
              const list = row.parentElement!;
              const scroller = scrollerOf(row);
              const listTop =
                list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
              const reach = Math.max(0, list.offsetHeight - scroller.clientHeight);
              scroller.scrollTop += listTop + share * reach;
              await frames();
              const rows = rowsOf(container, prefix);
              expect(rows.length, `${prefix} at ${share}`).toBeLessThan(40);
              nodes = Math.max(nodes, list.querySelectorAll("*").length);
              const view = scroller.getBoundingClientRect();
              const boxes = rows
                .map((entry) => entry.getBoundingClientRect())
                .filter((box) => box.bottom > view.top && box.top < view.bottom);
              expect(boxes.length, `${prefix} at ${share}`).toBeGreaterThan(1);
              boxes.slice(1).forEach((box, index) => {
                expect(box.top - boxes[index]!.bottom).toBeCloseTo(gap, 1);
              });
              for (const box of boxes) {
                expect(box.left).toBeGreaterThanOrEqual(view.left);
                expect(box.right).toBeLessThanOrEqual(view.right);
              }
              expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
              if (share === 1) expect(rows.at(-1)!.dataset.itemId).toBe(`${prefix}-${total - 1}`);
            }
            return nodes;
          };
          let total = 60;
          const toTop = async (prefix: string) => {
            for (const element of container.querySelectorAll<HTMLElement>(
              `${boardScrollportSelector}, [class~="md:overflow-y-auto"]`,
            )) {
              element.scrollTop = 0;
            }
            await frames();
            return prefix;
          };
          const surveyAll = async () => {
            const nodes: Record<string, number> = {};
            nodes.queue = await survey(await toTop("queue"), 10);
            if (width < 768) {
              await openLane(container, "Staged");
              expect(cardsIn(container, "queue")).toEqual([]);
            }
            nodes.staged = await survey(await toTop("staged"), 10);
            nodes.shipped = await survey("shipped", 8);
            if (width < 768) await openLane(container, "Cancelled");
            nodes.cancelled = await survey(await toTop("cancelled"), 10);
            return nodes;
          };
          try {
            if (width < 768) await openLane(container, "Staged");
            await act(async () =>
              [...container.querySelectorAll("button")]
                .find((button) => button.textContent?.startsWith("Merged archive"))!
                .click(),
            );
            if (width < 768) await openLane(container, "Queue");
            const small = await surveyAll();
            total = 300;
            show(total);
            await board.render();
            if (width < 768) await openLane(container, "Queue");
            const large = await surveyAll();
            for (const lane of ["queue", "staged", "shipped", "cancelled"]) {
              expect(large[lane], lane).toBeLessThan(small[lane]! * 1.25);
            }
          } finally {
            await board.close();
          }
        },
      );

      defineTest.runIf(inBrowser).each([375, 1280])(
        "keeps the tickets on screen still when others come and go above them, at %i px",
        async (width) => {
          await setup(width);
          const queue = varied("queue", "queued", 60);
          const staged = varied("staged", "ready-to-release", 60);
          const shipped = varied("shipped", "done", 60);
          const show = (items: ReadonlyArray<VibeItem>) => {
            fixture.boardResult = AsyncResult.success(makeSnapshot({ usesWorktrees: true, items }));
          };
          show([...queue, ...staged, ...shipped]);
          const board = await openBoard();
          const { container } = board;
          const topsOf = (prefix: string) => {
            const lane = rowsOf(container, prefix);
            const view = scrollerOf(lane[0]!).getBoundingClientRect();
            return new Map(
              lane
                .map((row) => [row.dataset.itemId!, row.getBoundingClientRect()] as const)
                .filter(([, box]) => box.bottom > view.top && box.top < view.bottom)
                .map(([itemId, box]) => [itemId, box.top]),
            );
          };
          const expectStill = async (prefix: string, items: ReadonlyArray<VibeItem>) => {
            const before = topsOf(prefix);
            expect(before.size).toBeGreaterThan(1);
            show(items);
            await board.render();
            await frames();
            const after = topsOf(prefix);
            for (const [itemId, top] of before) {
              expect(Math.abs((after.get(itemId) ?? Infinity) - top), itemId).toBeLessThan(2);
            }
          };
          try {
            for (const fromEnd of [0, 40, 400]) {
              show([...queue, ...staged, ...shipped]);
              await board.render();
              const scroller = scrollerOf(rowsOf(container, "queue")[0]!);
              for (let pass = 0; pass < 3; pass += 1) {
                scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - fromEnd;
                await frames();
              }
              // As when Auto-dequeue starts the first ticket.
              await expectStill("queue", [...queue.slice(1), ...staged, ...shipped]);
            }

            if (width < 768) await openLane(container, "Staged");
            await act(async () =>
              [...container.querySelectorAll("button")]
                .find((button) => button.textContent?.startsWith("Merged archive"))!
                .click(),
            );
            const added = { ...makeItem("added", "ready-to-release"), position: -1 };
            // The archive starts just inside the screen, or was scrolled past.
            for (const start of [6, 30, 60, -2_000]) {
              show([...queue, ...staged, ...shipped]);
              await board.render();
              const scroller = scrollerOf(rowsOf(container, "staged")[0]!);
              const archive = () =>
                [...scroller.querySelectorAll<HTMLElement>("[data-windowed-cards]")].at(-1)!;
              scroller.scrollTop = 0;
              await frames();
              const fromStart = () =>
                archive().getBoundingClientRect().top -
                scroller.getBoundingClientRect().top -
                start;
              for (let pass = 0; pass < 6; pass += 1) {
                scroller.scrollTop += fromStart();
                await frames();
              }
              expect(Math.abs(fromStart())).toBeLessThan(2);
              await expectStill("shipped", [...queue, added, ...staged, ...shipped]);
              await expectStill("shipped", [...queue, ...staged.slice(1), ...shipped]);
            }
            // At or near the end the browser scrolls up by itself as well.
            for (const fromEnd of [0, 40]) {
              show([...queue, ...staged, ...shipped]);
              await board.render();
              const scroller = scrollerOf(rowsOf(container, "shipped")[0]!);
              for (let pass = 0; pass < 3; pass += 1) {
                scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - fromEnd;
                await frames();
              }
              await expectStill("shipped", [...queue, ...staged.slice(1), ...shipped]);
            }
          } finally {
            await board.close();
          }
        },
      );

      defineTest.runIf(inBrowser).each([375, 1280])(
        "reaches the first ticket after many arrived at the top of the Queue, at %i px",
        async (width) => {
          await setup(width, 760);
          const queue = varied("queue", "queued", 200);
          let items: ReadonlyArray<VibeItem> = queue;
          const show = () => {
            fixture.boardResult = AsyncResult.success(makeSnapshot({ items }));
          };
          show();
          const board = await openBoard();
          const { container } = board;
          const scroller = scrollerOf(rowsOf(container, "queue")[0]!);
          const scrollTo = async (top: number) => {
            scroller.scrollTop = top;
            await frames();
          };
          const expectCards = () => {
            const view = scroller.getBoundingClientRect();
            const onScreen = rowsOf(container, "queue").filter((row) => {
              const box = row.getBoundingClientRect();
              return box.bottom > view.top && box.top < view.bottom;
            });
            expect(onScreen.length).toBeGreaterThan(1);
          };
          try {
            // At once, as the Home key does, and with a fast flick.
            for (const step of [Infinity, 1_200]) {
              for (const count of [6, 12, 20]) {
                items = queue;
                show();
                await board.render();
                await scrollTo(10_000);
                for (let index = 0; index < count; index += 1) {
                  items = [
                    { ...makeItem(`queue-new-${index}`, "queued"), position: -1 - index },
                    ...items,
                  ];
                  show();
                  await board.render();
                }
                while (scroller.scrollTop > 0) {
                  await scrollTo(Math.max(0, scroller.scrollTop - step));
                }
                expect(cardsIn(container, "queue")[0]).toBe(`queue-new-${count - 1}`);
                expect(rowsOf(container, "queue")[0]!.previousElementSibling).toBeNull();
                for (const top of [200, 1_000, 5_000]) {
                  await scrollTo(top);
                  expectCards();
                }
              }
            }
          } finally {
            await board.close();
          }
        },
      );

      defineTest.runIf(inBrowser)(
        "opens a ticket far down the lane and uses its menu on a phone",
        async () => {
          await setup(375, 760);
          fixture.boardResult = AsyncResult.success(
            makeSnapshot({ items: varied("queue", "queued", 200) }),
          );
          const board = await openBoard();
          const { container } = board;
          const pointer = await createPointer();
          try {
            const scroller = container.querySelector<HTMLElement>(boardScrollportSelector)!;
            scroller.scrollTop = scroller.scrollHeight / 2;
            await frames();
            const row = rowsOf(container, "queue").find((entry) => {
              const box = entry.getBoundingClientRect();
              return box.top > 200 && box.bottom < 600;
            })!;
            const itemId = row.dataset.itemId!;
            expect(Number(itemId.split("-")[1])).toBeGreaterThan(50);
            const menu = row.querySelector('[aria-label^="Reorder or move"]')!;
            await pointer.click(centerOf(menu));
            const bottom = await vi.waitFor(() => {
              const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                (candidate) => candidate.textContent === "Move to bottom",
              );
              expect(entry?.checkVisibility()).toBe(true);
              return entry!;
            });
            await settle(200);
            await pointer.click(centerOf(bottom));
            expect(fixture.moveItem).toHaveBeenLastCalledWith({
              environmentId: ENV_ID,
              input: { itemId, beforeItemId: null },
            });
            expect(card(container, itemId)?.closest("[data-item-id]")).toBe(row);
            await settle(200);

            row.scrollIntoView({ block: "center" });
            await frames();
            await pointer.click(centerOf(card(container, itemId)!));
            expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
              `Ticket ${itemId.split("-")[1]} `.trim(),
            );
            // Closing the details looks for this card, wherever the lane is by then.
            scroller.scrollTop = 0;
            await frames();
            expect(card(container, itemId)?.closest("[data-item-id]")).toBe(row);
          } finally {
            await board.close();
          }
        },
      );

      defineTest.runIf(inBrowser)(
        "drags a card far past the first cards of a long queue and drops it there",
        async () => {
          await setup(1280);
          fixture.boardResult = AsyncResult.success(
            makeSnapshot({ items: varied("queue", "queued", 200) }),
          );
          const board = await openBoard();
          const { container } = board;
          const pointer = await createPointer();
          try {
            const row = container.querySelector<HTMLElement>('[data-item-id="queue-2"]')!;
            const scroller = scrollerOf(row);
            const view = scroller.getBoundingClientRect();
            const start = centerOf(row.querySelector('[aria-label^="Reorder Ticket 2"]')!);
            const drag = await pointer.startDrag(start);
            await drag.moveTo({ x: start.x, y: start.y + 20 });
            await drag.moveTo({ x: start.x + 40, y: view.bottom - 12 });
            await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(5_000), {
              timeout: 20_000,
            });
            const middle = { x: start.x + 40, y: (view.top + view.bottom) / 2 };
            await drag.moveTo(middle);
            await vi.waitFor(async () => {
              const before = scroller.scrollTop;
              await frames();
              expect(scroller.scrollTop).toBe(before);
            });
            expect(row.isConnected).toBe(true);
            expect(row.querySelector('[data-dragging="true"]')).not.toBeNull();
            expect(rowsOf(container, "queue").length).toBeLessThan(40);
            expect(cardsIn(container, "queue")).not.toContain("queue-10");
            await drag.dropAt(middle);

            const { input } = fixture.moveItem.mock.lastCall![0] as {
              readonly input: { readonly itemId: string; readonly beforeItemId: string };
            };
            expect(input.itemId).toBe("queue-2");
            await frames();
            // It lands where it was let go, right above the card the server was told.
            const dropped = row.getBoundingClientRect();
            expect(Math.abs((dropped.top + dropped.bottom) / 2 - middle.y)).toBeLessThan(200);
            expect(row.nextElementSibling?.getAttribute("data-item-id")).toBe(input.beforeItemId);
            expect(Number(input.beforeItemId.split("-")[1])).toBeGreaterThan(30);
          } finally {
            await board.close();
          }
        },
      );
    });
  });

  it("does not redraw the board for any chat's tool calls, only its own card, and still ends and stops runs", async () => {
    const steerThreadId = `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:run-1` as ThreadId;
    const startedAt = "2026-12-10T11:59:00.000Z";
    const running = (id: string, latestToolSummary: string) => ({
      id,
      title: id,
      createdAt: startedAt,
      archivedAt: null,
      session: { status: "running", activeTurnId: `turn-${id}` },
      latestTurn: { turnId: `turn-${id}`, state: "running", startedAt, completedAt: null },
      pendingWork: null,
      backgroundTasks: null,
      latestToolSummary,
    });
    const intakeThreadId = `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}` as ThreadId;
    const chats = (toolSummary: string) =>
      ["worker-1", steerThreadId, intakeThreadId].map((id) => running(id, toolSummary));
    fixture.projectThreads = chats("Reading");
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: Array.from({ length: 20 }, (_, index) => makeItem(`queued-${index}`, "queued")),
        steering: {
          active: true,
          threadId: steerThreadId,
          startedAt: startedAt as IsoDateTime,
          promptSummary: "Tidy the queue",
        },
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const card = () => container.querySelector('[data-slot="vibe-auto-intake-card"]');
    const board = renderBoard(container);
    const publish = (threads: typeof fixture.projectThreads) =>
      act(async () => {
        fixture.projectThreads = threads;
        fixture.publishProjectThreads();
      });
    const strip = () => container.querySelector('[data-testid="vibe-board-steering-strip"]');
    try {
      await board.render();
      expect(strip()).not.toBeNull();
      fixture.boardRedraws = 0;
      for (let call = 0; call < 20; call += 1) await publish(chats(`Tool call ${call}`));
      expect(fixture.boardRedraws).toBe(0);
      expect(card()?.textContent).toContain("Tool call 19");

      const buttonIn = (parent: ParentNode, text: string) =>
        [...parent.querySelectorAll("button")].find((el) => el.textContent?.trim() === text)!;
      await act(async () => buttonIn(strip()!, "Stop").click());
      await act(async () =>
        buttonIn(
          document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]')!,
          "Stop steering",
        ).click(),
      );
      expect(fixture.interruptTurn).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { threadId: steerThreadId, turnId: `turn-${steerThreadId}` },
      });
      await act(async () => buttonIn(card()!, "Cancel").click());
      expect(fixture.interruptTurn).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { threadId: intakeThreadId, turnId: `turn-${intakeThreadId}` },
      });

      await publish([
        running("worker-1", "Reading"),
        {
          ...running(steerThreadId, "Done"),
          session: { status: "ready", activeTurnId: null },
          latestTurn: {
            turnId: "turn-steer",
            state: "completed",
            startedAt,
            completedAt: "2026-12-10T12:00:00.000Z",
          },
        },
      ]);
      expect(strip()).toBeNull();
      expect(card()).toBeNull();
    } finally {
      await board.unmount();
      container.remove();
    }
  });

  it("moves a queued card by the queue's current order, even when the card itself did not redraw", async () => {
    const queued = ["a", "b", "c", "d", "e"].map((id, position) => ({
      ...makeItem(id, "queued"),
      position,
    }));
    const first = makeSnapshot({ items: queued });
    fixture.boardResult = AsyncResult.success(first);
    const container = document.createElement("div");
    document.body.append(container);
    const board = renderBoard(container);
    const move = async (title: string, label: string) => {
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(`button[aria-label="Reorder or move ${title}"]`)!
          .click(),
      );
      await act(async () =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find((entry) => entry.textContent === label)!
          .click(),
      );
      return fixture.moveItem.mock.lastCall?.[0];
    };
    try {
      await board.render();
      fixture.redrawnCards.length = 0;
      fixture.boardResult = AsyncResult.success({
        ...first,
        items: first.items.filter((item) => item.itemId !== "c"),
      });
      await board.render();
      expect(fixture.redrawnCards).not.toContain("b");
      expect(await move("Item b", "Move down")).toMatchObject({
        input: { itemId: "b", beforeItemId: "e" },
      });
    } finally {
      await board.unmount();
      container.remove();
    }
  });

  it("shows compact quick Start and Stop buttons even with Auto enabled, supports swap when slots are full, and pauses Auto on Stop", async () => {
    const active = makeItem("active-1", "working");
    const reviewing = makeItem("review-1", "reviewing");
    const q1 = { ...makeItem("queued-1", "queued"), position: 1 };
    const q2 = { ...makeItem("queued-2", "queued"), position: 2 };

    // Case 1: Auto ON with an open slot (2 slots, 1 active) -> direct Start on queued card + Stop on active card.
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [active, q1, q2],
        autoDequeue: true,
        usesWorktrees: true,
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const board = renderBoard(container);
    try {
      await board.render();

      const startQ2 = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Start ${q2.title}"]`,
      );
      expect(startQ2).not.toBeNull();
      expect(startQ2!.disabled).toBe(false);
      // Keeps compact inline chrome (never bloated to 44px).
      expect(startQ2!.className).toContain("h-6");
      expect(startQ2!.className).not.toContain("min-h-11");
      expect(startQ2!.className).not.toContain("h-11");

      await act(async () => startQ2!.click());
      expect(fixture.startItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: q2.itemId },
      });

      const stopActive = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Stop ${active.title}"]`,
      );
      expect(stopActive).not.toBeNull();
      expect(stopActive!.className).toContain("h-6");
      expect(stopActive!.className).not.toContain("min-h-11");

      await act(async () => stopActive!.click());
      expect(fixture.moveItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: active.itemId, beforeItemId: null, pauseAutoDequeue: true },
      });

      // Case 2: Auto ON with all slots full (2/2 busy: working + reviewing) -> Start opens swap menu.
      fixture.startItem.mockClear();
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [active, reviewing, q1, q2],
          autoDequeue: true,
          usesWorktrees: true,
        }),
      );
      await board.render();

      const swapTrigger = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Start ${q2.title}"]`,
      );
      expect(swapTrigger).not.toBeNull();
      await act(async () => swapTrigger!.click());

      const menuItems = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      );
      const swapReviewOption = menuItems.find((el) => el.textContent?.includes(reviewing.title));
      expect(swapReviewOption).toBeDefined();

      await act(async () => swapReviewOption!.click());
      expect(fixture.startItem).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: q2.itemId, replaceItemId: reviewing.itemId },
      });
    } finally {
      await board.unmount();
      container.remove();
    }
  });

  describe("Add a slot and start", () => {
    const queued = makeItem("queued-1", "queued");
    const working = makeItem("active-1", "working");
    const reviewing = makeItem("review-1", "reviewing");
    const openMenu = async (label: string) => {
      const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(trigger).not.toBeNull();
      await act(async () => trigger!.click());
      return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    };
    const withBoard = async (
      overrides: Parameters<typeof makeSnapshot>[0],
      check: (board: ReturnType<typeof renderBoard>) => Promise<void>,
    ) => {
      fixture.startItem.mockClear();
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ usesWorktrees: true, maxConcurrentAgents: 1, ...overrides }),
      );
      const container = document.createElement("div");
      document.body.append(container);
      const board = renderBoard(container);
      try {
        await board.render();
        await check(board);
      } finally {
        await board.unmount();
        container.remove();
      }
    };
    const added = (from: number) => ({
      environmentId: ENV_ID,
      input: { itemId: queued.itemId, addSlotFrom: from },
    });

    it("is the last entry of a full board's Start menu, sends one start, and the new count shows", () =>
      withBoard({ items: [working, queued] }, async (board) => {
        let finish!: (value: { readonly _tag: "Success" }) => void;
        fixture.startItem.mockImplementationOnce(
          () => new Promise((resolve) => (finish = resolve)),
        );
        const items = await openMenu(`Start ${queued.title}`);
        expect(items.map((entry) => entry.textContent)).toEqual([
          `${working.title}Working`,
          "Add a slot and start (1 → 2)",
        ]);
        const entry = items.at(-1)!;
        expect(entry.previousElementSibling?.getAttribute("role")).toBe("separator");
        await act(async () => {
          entry.click();
          entry.click();
        });
        expect(fixture.startItem.mock.calls).toEqual([[added(1)]]);
        await act(async () => finish({ _tag: "Success" }));

        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            usesWorktrees: true,
            maxConcurrentAgents: 2,
            items: [working, { ...queued, status: "working" }, makeItem("queued-2", "queued")],
          }),
        );
        await board.render();
        expect(document.querySelector('[aria-label="Concurrent agents"]')?.textContent).toContain(
          "2 agents",
        );
        await openMenu("Start Item queued-2");
        expect(document.body.textContent).toContain("Slots full (2/2)");
        expect(document.body.textContent).toContain("Add a slot and start (2 → 3)");
      }));

    it("is in the phone card menu and in the dialog that chooses an item to swap", () =>
      withBoard({ items: [working, reviewing, queued], maxConcurrentAgents: 2 }, async () => {
        const label = "Add a slot and start (2 → 3)";
        const phone = `Reorder or move ${queued.title}`;
        const direct = (await openMenu(phone)).find((entry) => entry.textContent === label);
        await act(async () => direct!.click());
        expect(fixture.startItem.mock.calls).toEqual([[added(2)]]);

        fixture.startItem.mockClear();
        const choose = (await openMenu(phone)).find((entry) =>
          entry.textContent?.includes("Swap into active slot"),
        );
        await act(async () => choose!.click());
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        const button = [...dialog.querySelectorAll("button")].find(
          (entry) => entry.textContent === label,
        );
        await act(async () => button!.click());
        expect(fixture.startItem.mock.calls).toEqual([[added(2)]]);
      }));

    it("says why it is off at the maximum and is left out of a plain folder", async () => {
      const busy = Array.from({ length: 32 }, (_, index) => makeItem(`busy-${index}`, "working"));
      await withBoard({ items: [...busy, queued], maxConcurrentAgents: 32 }, async () => {
        const entry = (await openMenu(`Start ${queued.title}`)).at(-1)!;
        expect(entry.textContent).toBe("Add a slot and startAlready at the maximum of 32 agents.");
        expect(entry.getAttribute("aria-disabled")).toBe("true");
        await act(async () => entry.click());
        expect(fixture.startItem).not.toHaveBeenCalled();
      });
      await withBoard({ items: [working, queued], usesWorktrees: false }, async () => {
        const items = await openMenu(`Start ${queued.title}`);
        expect(items).toHaveLength(1);
        expect(document.body.textContent).not.toContain("Add a slot");
      });
    });
  });

  it("applies optimistic queue order immediately on reorder without snapping back before stream catchup", async () => {
    const q1 = { ...makeItem("q-1", "queued"), title: "First queued", position: 1 };
    const q2 = { ...makeItem("q-2", "queued"), title: "Second queued", position: 2 };
    let resolveMove!: (value: {
      readonly _tag: "Success";
      readonly value: { readonly itemId: VibeItemId; readonly updatedAt: string };
    }) => void;
    fixture.moveItem.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMove = resolve;
        }),
    );

    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [q1, q2], autoDequeue: false }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const board = renderBoard(container);
    try {
      await board.render();
      const cardOrder = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('button[id^="vibe-item-card-"]'),
        ).map((el) => el.id);
      expect(cardOrder()).toEqual(["vibe-item-card-q-1", "vibe-item-card-q-2"]);

      // Open mobile reorder menu on Second queued -> Move to top.
      const menuTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Reorder or move Second queued"]',
      );
      expect(menuTrigger).not.toBeNull();
      await act(async () => menuTrigger!.click());
      const moveTop = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes("Move to top"));
      expect(moveTop).toBeDefined();

      await act(async () => moveTop!.click());
      // Order updates immediately while RPC is still pending!
      expect(cardOrder()).toEqual(["vibe-item-card-q-2", "vibe-item-card-q-1"]);

      // Even right after RPC resolves (before stream emits updated snapshot), order stays [q-2, q-1].
      await act(async () => {
        resolveMove({
          _tag: "Success",
          value: { itemId: q2.itemId, updatedAt: "2026-12-10T12:05:00.000Z" },
        });
      });
      expect(cardOrder()).toEqual(["vibe-item-card-q-2", "vibe-item-card-q-1"]);

      // Once stream snapshot arrives with the updated positions, order remains seamlessly [q-2, q-1].
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [
            { ...q2, position: 0, updatedAt: "2026-12-10T12:05:00.000Z" },
            { ...q1, position: 1 },
          ],
          autoDequeue: false,
        }),
      );
      await board.render();
      expect(cardOrder()).toEqual(["vibe-item-card-q-2", "vibe-item-card-q-1"]);
    } finally {
      await board.unmount();
      container.remove();
    }
  });

  it("renders project actions and Git info/actions chips in the Vibe header, runs scripts without leaving the board, and respects board repositoryRoot across remote environments", async () => {
    const remoteEnvId = "env-remote" as EnvironmentId;
    const devScript: ProjectScript = {
      id: "dev",
      name: "Dev",
      command: "pnpm dev",
      icon: "play",
      runOnWorktreeCreate: false,
    };
    const testScript: ProjectScript = {
      id: "test",
      name: "Test",
      command: "pnpm test",
      icon: "test",
      runOnWorktreeCreate: false,
    };
    fixture.configs = new Map([
      [remoteEnvId, { providers: [], environment: { label: "Remote Linux" } }],
    ]);
    fixture.projects = [
      {
        environmentId: remoteEnvId,
        id: PROJECT_ID,
        title: "Acme App",
        workspaceRoot: "/srv/acme",
        defaultModelSelection: null,
        scripts: [devScript, testScript],
      },
    ];
    fixture.vcsStatusByScope.set(`${remoteEnvId}:/srv/acme/packages/app`, {
      isRepo: true,
      refName: "main",
      isDefaultRef: true,
      hasUpstream: true,
      hasPrimaryRemote: true,
      aheadCount: 2,
      behindCount: 1,
      aheadOfDefaultCount: 0,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          { path: "src/index.ts", insertions: 12, deletions: 4 },
          { path: "src/app.ts", insertions: 3, deletions: 1 },
        ],
        insertions: 15,
        deletions: 5,
      },
      pr: null,
    });
    const baseSnapshot = makeSnapshot({ status: "running", usesWorktrees: true, items: [] });
    fixture.boardResult = AsyncResult.success({
      ...baseSnapshot,
      gitRepoPath: "./packages/app",
      repositoryRoot: "/srv/acme/packages/app",
      board: {
        ...baseSnapshot.board,
        gitRepoPath: "./packages/app",
      },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render(remoteEnvId);

      const header = container.querySelector("header")!;
      expect(header.querySelector('[data-slot="vibe-board-project-controls"]')).not.toBeNull();

      // Git info chip & Git actions use the remote environment and board repositoryRoot
      const gitInfoChip = header.querySelector('[data-slot="vibe-git-info-chip"]');
      expect(gitInfoChip).not.toBeNull();
      expect(gitInfoChip?.textContent).toContain("main");
      expect(gitInfoChip?.textContent).toContain("↑2");
      expect(gitInfoChip?.textContent).toContain("↓1");
      expect(gitInfoChip?.textContent).toContain("2");
      expect(header.querySelector('[aria-label="Git actions"]')).not.toBeNull();
      expect(fixture.vcsStatusQueries).toContainEqual({
        environmentId: remoteEnvId,
        cwd: "/srv/acme/packages/app",
      });

      // Running a configured project action opens the in-board terminal drawer and writes the command
      const runDevButton = header.querySelector<HTMLButtonElement>('button[aria-label="Run Dev"]');
      expect(runDevButton).not.toBeNull();
      await act(async () => runDevButton!.click());

      expect(fixture.terminalOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: remoteEnvId,
          input: expect.objectContaining({
            threadId: `vibe-board-${PROJECT_ID}`,
            cwd: "/srv/acme",
          }),
        }),
      );
      expect(fixture.terminalWrite).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: remoteEnvId,
          input: expect.objectContaining({
            threadId: `vibe-board-${PROJECT_ID}`,
            data: "pnpm dev\r",
          }),
        }),
      );

      const drawer = container.querySelector('[data-slot="vibe-board-terminal-drawer"]');
      expect(drawer).not.toBeNull();
      expect(drawer?.getAttribute("data-environment-id")).toBe(remoteEnvId);
      expect(drawer?.getAttribute("data-cwd")).toBe("/srv/acme");

      // Hiding the drawer removes it while keeping a header toggle when sessions exist
      fixture.boardTerminals = [
        {
          target: {
            environmentId: remoteEnvId,
            threadId: `vibe-board-${PROJECT_ID}` as ThreadId,
            terminalId: "term-1",
          },
          state: { hasRunningSubprocess: true },
        },
      ];
      const hideBtn = drawer!.querySelector<HTMLButtonElement>(
        'button[aria-label="Hide project terminal"]',
      )!;
      await act(async () => hideBtn.click());
      expect(container.querySelector('[data-slot="vibe-board-terminal-drawer"]')).toBeNull();

      const reopenBtn = header.querySelector<HTMLButtonElement>(
        'button[aria-label="Show project terminal"]',
      );
      expect(reopenBtn).not.toBeNull();
      await act(async () => reopenBtn!.click());
      expect(container.querySelector('[data-slot="vibe-board-terminal-drawer"]')).not.toBeNull();
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("degrades cleanly when a project has no scripts and is not a Git repo, and lets users add an action", async () => {
    fixture.projects = [
      {
        environmentId: ENV_ID,
        id: PROJECT_ID,
        title: "Plain Folder",
        workspaceRoot: "/Users/me/plain",
        defaultModelSelection: null,
        scripts: [],
      },
    ];
    fixture.vcsStatusByScope.set(`${ENV_ID}:/Users/me/plain`, {
      isRepo: false,
      refName: null,
      isDefaultRef: false,
      hasUpstream: false,
      hasPrimaryRemote: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      pr: null,
    });
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ status: "running", usesWorktrees: false, items: [] }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const header = container.querySelector("header")!;
      // Git info chip and Git actions stay cleanly hidden on non-Git projects
      expect(header.querySelector('[data-slot="vibe-git-info-chip"]')).toBeNull();
      expect(header.querySelector('[aria-label="Git actions"]')).toBeNull();
      expect(header.textContent).not.toContain("Initialize Git");

      // Project actions button is still available and can open the Add Action dialog
      const actionsBtn = header.querySelector<HTMLButtonElement>('button[aria-label="Actions"]');
      expect(actionsBtn).not.toBeNull();
      await act(async () => actionsBtn!.click());

      const addActionMenuItem = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent?.includes("Add action"));
      expect(addActionMenuItem).toBeDefined();
      await act(async () => addActionMenuItem!.click());

      const nameInput = document.querySelector<HTMLInputElement>("#script-name");
      const commandInput = document.querySelector<HTMLTextAreaElement>("#script-command");
      expect(nameInput).not.toBeNull();
      expect(commandInput).not.toBeNull();

      const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      const textareaSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      await act(async () => {
        inputSetter?.call(nameInput, "Lint");
        nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
        textareaSetter?.call(commandInput, "pnpm lint");
        commandInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const saveBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === "Save action",
      );
      expect(saveBtn).toBeDefined();
      await act(async () => saveBtn!.click());

      expect(fixture.updateProject).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          scripts: [
            expect.objectContaining({
              id: "lint",
              name: "Lint",
              command: "pnpm lint",
            }),
          ],
        },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "keeps project actions, host vitals and board settings aligned on phones and preserves desktop Git controls",
    async () => {
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const devScript: ProjectScript = {
        id: "dev",
        name: "Dev",
        command: "pnpm dev",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      fixture.projects = [
        {
          environmentId: ENV_ID,
          id: PROJECT_ID,
          title: "Acme App",
          workspaceRoot: "/Users/me/acme",
          defaultModelSelection: null,
          scripts: [devScript],
        },
      ];
      fixture.vcsStatusByScope.set(`${ENV_ID}:/Users/me/acme`, {
        isRepo: true,
        refName: "main",
        isDefaultRef: true,
        hasUpstream: true,
        hasPrimaryRemote: true,
        aheadCount: 2,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "src/index.ts", insertions: 10, deletions: 2 }],
          insertions: 10,
          deletions: 2,
        },
        pr: null,
      });
      const baseSnapshot = makeSnapshot({
        status: "running",
        usesWorktrees: true,
        items: [
          {
            ...makeItem("active", "working"),
            itemType: "feature",
            priority: "medium",
            tags: ["ui" as VibeTag],
          },
        ],
      });
      fixture.primaryEnvironmentId = ENV_ID;
      fixture.hostVitalsByEnv.set(ENV_ID, {
        readAt: DateTime.makeUnsafe(0),
        battery: { percent: 100, pluggedIn: true },
        storage: { freeBytes: 8_800_000_000, totalBytes: 500_000_000_000 },
      });
      fixture.boardResult = AsyncResult.success({
        ...baseSnapshot,
        board: { ...baseSnapshot.board, targetGrade: "A+" },
        repositoryRoot: "/Users/me/acme",
      });

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);

      const distinctRowCenters = (elements: ReadonlyArray<Element>) => {
        const centers: number[] = [];
        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          const centerY = rect.top + rect.height / 2;
          if (!centers.some((existing) => Math.abs(existing - centerY) <= 4)) {
            centers.push(centerY);
          }
        }
        return centers;
      };

      try {
        for (const width of [402, 430, 680]) {
          await page.viewport(width, 812);
          await render();
          const header = container.querySelector<HTMLElement>("header")!;
          const heading = header.querySelector("h1")!;
          const statusLight = header.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-status-light"]',
          )!;
          const menuToggle = header.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          const buttons = [...header.querySelectorAll("button")].filter(
            (button) => button.offsetWidth,
          );
          const byLabel = (label: string, list = buttons) =>
            list.find((button) => button.getAttribute("aria-label") === label)!;

          expect(heading.previousElementSibling!.getBoundingClientRect().width).toBe(16);
          expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
          expect(header.offsetHeight).toBeLessThanOrEqual(48);
          expect(distinctRowCenters([heading, statusLight, menuToggle])).toHaveLength(1);
          for (const el of [statusLight, menuToggle]) {
            const rect = el.getBoundingClientRect();
            expect(rect.height).toBe(28);
            for (const x of [rect.left + 1, rect.right - 1]) {
              expect(
                document.elementFromPoint(x, rect.top + rect.height / 2)?.closest("button"),
              ).toBe(el);
            }
          }
          if (width === 402) {
            // Consolidated mobile three-dots menu opens cleanly and exposes nested project/Git menus, Release, New item, and Pause.
            await act(async () => menuToggle.click());
            const mobileMenu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
            const menuButtons = [...mobileMenu.querySelectorAll("button")].filter(
              (button) => button.offsetWidth,
            );
            for (const label of ["Actions", "Git actions"]) {
              const trigger = byLabel(label, menuButtons);
              await act(async () => userEvent.click(trigger));
              await vi.waitFor(() =>
                expect(document.querySelector('[role="menu"]'), label).not.toBeNull(),
              );
              await act(async () => userEvent.keyboard("{Escape}"));
              await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
            }
            await act(async () =>
              mobileMenu
                .querySelector<HTMLButtonElement>(
                  '[data-testid="vibe-board-mobile-release-button"]',
                )!
                .click(),
            );
            const close = container.querySelector<HTMLButtonElement>(
              '[aria-label="Release & Deploy"] button',
            )!;
            await act(async () => close.click());
            expect(container.querySelector('[aria-label="Release & Deploy"]')).toBeNull();
            await act(async () => menuToggle.click());
            const menuForNew = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
            await act(async () =>
              [...menuForNew.querySelectorAll("button")]
                .find((button) => button.innerText.trim() === "New item")!
                .click(),
            );
            expect(document.querySelector("#vibe-auto-prompt")).not.toBeNull();
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() => expect(document.querySelector("#vibe-auto-prompt")).toBeNull());
            await act(async () => menuToggle.click());
            const menuForPause = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
            await act(async () =>
              menuForPause
                .querySelector<HTMLButtonElement>('button[aria-label="Pause Vibe board"]')!
                .click(),
            );
            expect(fixture.updateBoard).toHaveBeenCalledWith({
              environmentId: ENV_ID,
              input: { projectId: PROJECT_ID, status: "paused" },
            });
          }
        }

        // Desktop (1280px): single-row header with project actions, Git info chip, and Git actions
        await page.viewport(1280, 800);
        await render();
        const desktopHeader = container.querySelector<HTMLElement>("header")!;
        const summaryBar = container.querySelector<HTMLElement>(
          '[data-slot="vibe-board-summary-bar"]',
        )!;
        expect(desktopHeader.scrollWidth).toBeLessThanOrEqual(desktopHeader.clientWidth);
        expect(
          desktopHeader.getBoundingClientRect().height + summaryBar.getBoundingClientRect().height,
        ).toBeLessThanOrEqual(116);

        const runDevBtn = desktopHeader.querySelector<HTMLButtonElement>(
          'button[aria-label="Run Dev"]',
        )!;
        const gitInfoChip = desktopHeader.querySelector<HTMLElement>(
          '[data-slot="vibe-git-info-chip"]',
        )!;
        const gitOptionsBtn = desktopHeader.querySelector<HTMLButtonElement>(
          'button[aria-label="Git action options"]',
        )!;
        const desktopHeading = desktopHeader.querySelector<HTMLElement>("h1")!;
        expect(runDevBtn).not.toBeNull();
        expect(gitInfoChip).not.toBeNull();
        expect(gitOptionsBtn).not.toBeNull();

        for (const control of [runDevBtn, gitInfoChip, gitOptionsBtn]) {
          const rect = control.getBoundingClientRect();
          expect(rect.height).toBeGreaterThanOrEqual(24);
          expect(rect.height).toBeLessThanOrEqual(32);
        }
        expect(
          distinctRowCenters([desktopHeading, runDevBtn, gitInfoChip, gitOptionsBtn]),
        ).toHaveLength(1);

        // 3. 768px md boundary (desktop inline) and 767px (mobile progressive disclosure via More): projectControls stay accessible with clean geometry.
        await page.viewport(768, 900);
        await render();
        const desktopBoundaryHeader = container.querySelector<HTMLElement>("header")!;
        const desktopBoundaryControls = desktopBoundaryHeader.querySelector<HTMLElement>(
          '[data-slot="vibe-board-project-controls"]',
        );
        expect(desktopBoundaryControls).not.toBeNull();
        expect(getComputedStyle(desktopBoundaryControls!).display).not.toBe("none");
        expect(desktopBoundaryControls!.getBoundingClientRect().width).toBeGreaterThan(20);
        expect(desktopBoundaryHeader.scrollWidth).toBeLessThanOrEqual(
          desktopBoundaryHeader.clientWidth,
        );

        await page.viewport(767, 900);
        await render();
        const mobileBoundaryHeader = container.querySelector<HTMLElement>("header")!;
        await act(async () =>
          mobileBoundaryHeader
            .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-menu-toggle"]')!
            .click(),
        );
        const mobileBoundaryControls = document.querySelector<HTMLElement>(
          '#vibe-board-mobile-menu [data-slot="vibe-board-project-controls"]',
        );
        expect(mobileBoundaryControls).not.toBeNull();
        expect(mobileBoundaryControls!.getBoundingClientRect().width).toBeGreaterThan(20);
        expect(mobileBoundaryHeader.scrollWidth).toBeLessThanOrEqual(
          mobileBoundaryHeader.clientWidth,
        );
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  it("renders HostVitalsChip scoped to the board's environmentId (including remote environments) and opens the interactive storage cleanup popover", async () => {
    const remoteEnvId = "remote-build-host" as EnvironmentId;
    fixture.primaryEnvironmentId = ENV_ID;
    fixture.configs = new Map([
      [ENV_ID, { providers: [], environment: { label: "Studio Mac" } }],
      [remoteEnvId, { providers: [], environment: { label: "Build Server" } }],
    ]);
    fixture.projects = [
      {
        environmentId: remoteEnvId,
        id: PROJECT_ID,
        title: "Remote Acme",
        workspaceRoot: "/Users/me/remote-acme",
        defaultModelSelection: null,
      },
    ];
    fixture.boardResult = AsyncResult.success(makeSnapshot({}));
    fixture.hostVitalsByEnv.set(remoteEnvId, {
      readAt: DateTime.makeUnsafe(0),
      battery: { percent: 76, pluggedIn: false },
      storage: { freeBytes: 18_000_000_000, totalBytes: 500_000_000_000 },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render(remoteEnvId);
      const header = container.querySelector<HTMLElement>("header")!;
      const chips = header.querySelectorAll<HTMLElement>('[data-slot="host-vitals-chip"]');
      expect(chips).toHaveLength(1);
      expect(chips[0]?.getAttribute("data-environment-id")).toBe(remoteEnvId);
      expect(chips[0]?.textContent).toContain("18 GB");
      expect(fixture.hostVitalsQueries).toContain(remoteEnvId);
      expect(fixture.hostVitalsQueries).not.toContain(ENV_ID);

      const trigger = chips[0]?.querySelector<HTMLButtonElement>("button");
      expect(trigger).not.toBeNull();
      await act(async () => trigger?.click());
      expect(document.body.textContent).toContain("Free up storage space");
      expect(document.body.textContent).toContain("Dedicated workspace on Build Server");

      // Also renders cleanly while board snapshot has not loaded yet.
      fixture.boardResult = AsyncResult.initial();
      await render(remoteEnvId);
      const loadingChips = container
        .querySelector<HTMLElement>("header")!
        .querySelectorAll<HTMLElement>('[data-slot="host-vitals-chip"]');
      expect(loadingChips).toHaveLength(1);
      expect(loadingChips[0]?.getAttribute("data-environment-id")).toBe(remoteEnvId);
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps the board header storage chip compact, aligned on Row 1 on sidebar-open desktop (<= 2 rows, popover inside pane), and mount-stable across mobile/desktop resizes",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const distinctRowCenters = (elements: ReadonlyArray<Element>) => {
        const centers: number[] = [];
        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const centerY = rect.top + rect.height / 2;
          if (!centers.some((existing) => Math.abs(existing - centerY) <= 4)) {
            centers.push(centerY);
          }
        }
        return centers.toSorted((a, b) => a - b);
      };

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          status: "running",
          usesWorktrees: true,
          releaseApproval: "auto",
        }),
      );
      fixture.defaultVcsStatus = {
        isRepo: true,
        refName: "main",
        isDefaultRef: true,
        hasUpstream: true,
        hasPrimaryRemote: true,
        aheadCount: 0,
        behindCount: 0,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        pr: null,
      };
      fixture.primaryEnvironmentId = ENV_ID;
      fixture.hostVitalsByEnv.set(ENV_ID, {
        readAt: DateTime.makeUnsafe(0),
        battery: { percent: 100, pluggedIn: true },
        storage: { freeBytes: 48_000_000_000, totalBytes: 500_000_000_000 },
      });

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        // 1. Mobile (375px and 430px) + tablet sm:max-md (680px): single-row header (<= 48px), HostVitalsChip lives inside the mobile three-dots menu, compact height (<= 30px), font-size parity with battery, no overflow.
        for (const [width, height] of [
          [375, 812],
          [430, 932],
          [680, 800],
        ] as const) {
          await page.viewport(width, height);
          await render();
          const header = container.querySelector<HTMLElement>("header")!;
          expect(header.scrollWidth, `overflow at ${width}px`).toBeLessThanOrEqual(
            header.clientWidth,
          );
          expect(
            header.getBoundingClientRect().height,
            `header height at ${width}px`,
          ).toBeLessThanOrEqual(48);
          const menuToggle = header.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          if (menuToggle.getAttribute("aria-expanded") !== "true") {
            await act(async () => menuToggle.click());
          }
          const mobileMenu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
          const chips = mobileMenu.querySelectorAll<HTMLElement>('[data-slot="host-vitals-chip"]');
          expect(chips, `chip count at ${width}px`).toHaveLength(1);
          const btn = chips[0]!.querySelector<HTMLButtonElement>("button")!;
          const batterySpan = chips[0]!.querySelector<HTMLSpanElement>("span")!;
          const btnRect = btn.getBoundingClientRect();
          const menuRect = mobileMenu.getBoundingClientRect();
          expect(btnRect.height, `chip height at ${width}px`).toBeLessThanOrEqual(30);
          expect(btnRect.height, `chip min height at ${width}px`).toBeGreaterThanOrEqual(24);
          expect(btnRect.right, `chip right bound at ${width}px`).toBeLessThanOrEqual(
            menuRect.right + 0.5,
          );
          // Battery and storage pills stay typographically matched (11px below md, including 640-767px).
          expect(getComputedStyle(btn).fontSize, `font size parity at ${width}px`).toBe(
            getComputedStyle(batterySpan).fontSize,
          );
          await act(async () => menuToggle.click());
        }

        // Open the cleanup popover on desktop (768px) and verify it stays open when resizing to sidebar-open desktop (1280px).
        await page.viewport(768, 800);
        await render();
        const desktopHeader768 = container.querySelector<HTMLElement>("header")!;
        const storageBtnDesktop = desktopHeader768.querySelector<HTMLButtonElement>(
          '[data-slot="host-vitals-chip"] button',
        )!;
        await act(async () => storageBtnDesktop.click());
        expect(document.body.textContent).toContain("Free up storage space");

        // 2. Sidebar-open desktop (1280x800 viewport with 288px sidebar -> 992px main pane offset by 288px):
        //    HostVitalsChip stays on Row 1 beside status, total header stays <= 2 rows (<= 96px),
        //    and the cleanup popover stays strictly inside the board pane (never crosses the left sidebar divider).
        await page.viewport(1280, 800);
        container.style.marginLeft = "288px";
        container.style.width = "992px";
        await render();
        expect(document.body.textContent).toContain("Free up storage space");

        const popoverEl = document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
        const paneRect = container.getBoundingClientRect();
        const popoverRect = popoverEl.getBoundingClientRect();
        expect(popoverRect.left).toBeGreaterThanOrEqual(paneRect.left - 1);
        expect(popoverRect.right).toBeLessThanOrEqual(paneRect.right + 1);

        // Close popover before measuring header layout.
        const desktopStorageBtn = container.querySelector<HTMLButtonElement>(
          '[data-slot="host-vitals-chip"] button',
        )!;
        await act(async () => desktopStorageBtn.click());

        const desktopHeader = container.querySelector<HTMLElement>("header")!;
        const desktopSummaryBar = container.querySelector<HTMLElement>(
          '[data-slot="vibe-board-summary-bar"]',
        )!;
        const desktopChips = desktopHeader.querySelectorAll<HTMLElement>(
          '[data-slot="host-vitals-chip"]',
        );
        expect(desktopChips).toHaveLength(1);
        const desktopHeading = desktopHeader.querySelector<HTMLElement>("h1")!;
        const desktopStatus = desktopHeader.querySelector<HTMLElement>(
          '[data-testid="vibe-board-status-badge"]',
        )!;

        const desktopReleaseBtn = desktopHeader.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-desktop-release-button"]',
        )!;
        const desktopPauseBtn = [
          ...desktopHeader.querySelectorAll<HTMLButtonElement>("button"),
        ].find((b) => b.getAttribute("aria-label") === "Pause Vibe board")!;
        const desktopNewBtn = [...desktopHeader.querySelectorAll<HTMLButtonElement>("button")].find(
          (b) => b.textContent?.trim() === "New item",
        )!;
        const desktopAgentsSelect = desktopSummaryBar.querySelector<HTMLElement>(
          '[aria-label="Concurrent agents"]',
        )!;
        const desktopHeaderRect = desktopHeader.getBoundingClientRect();
        const desktopBtnRect = desktopStorageBtn.getBoundingClientRect();
        expect(desktopHeader.scrollWidth).toBeLessThanOrEqual(desktopHeader.clientWidth);
        expect(desktopBtnRect.height).toBeGreaterThanOrEqual(24);
        expect(desktopBtnRect.height).toBeLessThanOrEqual(32);
        // Consolidated desktop primary header stays strictly single-row even in a 992px sidebar-open pane.
        expect(
          distinctRowCenters([
            desktopHeading,
            desktopStatus,
            desktopStorageBtn,
            desktopReleaseBtn,
            desktopPauseBtn,
            desktopNewBtn,
          ]),
        ).toHaveLength(1);
        expect(desktopHeaderRect.height).toBeLessThanOrEqual(56);

        // 3. Wide desktop (1520px viewport with 288px sidebar -> 1232px main pane): single-row header and summary bar.
        await page.viewport(1520, 900);
        container.style.width = "1232px";
        await render();
        expect(
          distinctRowCenters([
            desktopHeading,
            desktopStatus,
            desktopStorageBtn,
            desktopReleaseBtn,
            desktopPauseBtn,
            desktopNewBtn,
          ]),
        ).toHaveLength(1);
        expect(
          distinctRowCenters([
            desktopSummaryBar.querySelector<HTMLElement>(
              '[data-testid="vibe-board-models-toggle"]',
            )!,
            desktopAgentsSelect,
            desktopSummaryBar.querySelector<HTMLElement>('[aria-label="Target grade"]')!,
            desktopSummaryBar.querySelector<HTMLElement>(
              '[data-testid="vibe-board-steer-button"]',
            )!,
          ]),
        ).toHaveLength(1);
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest(
    "steers the selected Auto-route once and discards cancelled or stale input",
    async () => {
      if (inBrowser) await import("../../index.css");
      fixture.steerAutoIntake.mockClear();
      fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));
      const requests = ["First", "Second"].map((title) => ({
        id: `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}:${title}` as ThreadId,
        title,
        createdAt: new Date().toISOString(),
        archivedAt: null,
        session: { status: "running", activeTurnId: "turn-" + title },
        latestTurn: {
          state: "running" as const,
          startedAt: new Date().toISOString(),
          completedAt: null,
        },
        pendingWork: null,
        backgroundTasks: null,
        latestToolSummary: null,
      }));
      fixture.projectThreads = requests;
      const container = document.createElement("div");
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const trigger = (title: string) =>
        container.querySelector<HTMLButtonElement>(
          `button[aria-label="Steer Auto-route: ${title}"]`,
        )!;
      const open = async (title: string) => {
        expect(trigger(title).querySelectorAll('svg[data-vibe-action-icon="steer"]')).toHaveLength(
          1,
        );
        await act(async () => trigger(title).click());
        const editor = container.querySelector<HTMLTextAreaElement>(
          `textarea[aria-label="Steering instruction for ${title}"]`,
        )!;
        expect(document.activeElement).toBe(editor);
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
            editor,
            "  Only mobile  ",
          );
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        return editor;
      };
      try {
        await render();
        await open("First");
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('button[aria-label="Cancel steering"]')!
            .click(),
        );
        expect(document.activeElement).toBe(trigger("First"));
        expect(fixture.steerAutoIntake).not.toHaveBeenCalled();
        const editor = await open("Second");
        await act(async () => {
          for (let i = 0; i < 2; i++)
            editor.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
            );
        });
        expect(fixture.steerAutoIntake).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: {
            projectId: PROJECT_ID,
            threadId: requests[1]!.id,
            activeTurnId: "turn-Second",
            message: "Only mobile",
          },
        });
        await open("First");
        fixture.projectThreads = [requests[1]!];
        await render();
        expect(trigger("First")).toBeNull();
        expect(
          container.querySelector('textarea[aria-label="Steering instruction for First"]'),
        ).toBeNull();
        expect(fixture.steerAutoIntake).toHaveBeenCalledTimes(1);
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  it("renders active Auto-route intake chats in Queue with open-chat link, cancel action, and automatic clearing", async () => {
    const intakeThreadId = `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}:abc123` as ThreadId;
    const finishedIntakeId = `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}:done99` as ThreadId;
    fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [] }));
    fixture.projectThreads = [
      {
        id: intakeThreadId,
        title: "Auto: Fix mobile keyboard overlap",
        createdAt: "2026-12-10T11:59:30.000Z",
        archivedAt: null,
        session: { status: "running", activeTurnId: "turn-intake-1" },
        latestTurn: {
          state: "running",
          startedAt: "2026-12-10T11:59:30.000Z",
          completedAt: null,
        },
        pendingWork: null,
        backgroundTasks: null,
        latestToolSummary: "Inspecting existing Vibe items",
      },
      {
        id: finishedIntakeId,
        title: "Auto: Already routed request",
        createdAt: "2026-12-10T11:50:00.000Z",
        archivedAt: null,
        session: { status: "ready", activeTurnId: null },
        latestTurn: {
          state: "completed",
          startedAt: "2026-12-10T11:50:00.000Z",
          completedAt: "2026-12-10T11:51:00.000Z",
        },
        pendingWork: null,
        backgroundTasks: null,
        latestToolSummary: null,
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      // Only the active Auto-route intake chat renders; the finished one does not.
      const cards = container.querySelectorAll<HTMLElement>('[data-slot="vibe-auto-intake-card"]');
      expect(cards).toHaveLength(1);
      const card = cards[0]!;
      expect(card.getAttribute("data-thread-id")).toBe(intakeThreadId);
      expect(card.textContent).toContain("Auto-route");
      expect(card.textContent).toContain("Routing…");
      expect(card.textContent).toContain("Fix mobile keyboard overlap");
      expect(card.textContent).toContain("Inspecting existing Vibe items");

      // Empty state is suppressed while an active Auto-route card occupies Queue,
      // while the Queue count badge still reflects 0 regular queued items.
      expect(container.textContent).not.toContain("Queue is empty");
      const queueTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (tab) => tab.textContent?.includes("Queue"),
      );
      expect(queueTab?.textContent).toContain("0");

      // Open-chat link targets the exact environment + vibe-intake thread.
      const openLink = card.querySelector<HTMLAnchorElement>("a");
      expect(openLink).not.toBeNull();
      expect(openLink?.getAttribute("data-to")).toBe("/$environmentId/$threadId");
      expect(JSON.parse(openLink?.getAttribute("data-params") ?? "{}")).toEqual({
        environmentId: ENV_ID,
        threadId: intakeThreadId,
      });

      // Clicking Cancel interrupts the intake thread and switches the button into Cancelling…
      let resolveInterrupt: ((value: { _tag: "Success" }) => void) | null = null;
      fixture.interruptTurn.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInterrupt = resolve;
          }),
      );
      const cancelBtn = card.querySelector<HTMLButtonElement>(
        'button[aria-label^="Cancel Auto-route:"]',
      );
      expect(cancelBtn?.textContent).toContain("Cancel");

      await act(async () => {
        cancelBtn?.click();
      });
      // Double-click while in flight does not dispatch twice.
      await act(async () => {
        cancelBtn?.click();
      });
      expect(fixture.interruptTurn).toHaveBeenCalledTimes(1);
      expect(fixture.interruptTurn).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { threadId: intakeThreadId, turnId: "turn-intake-1" },
      });
      expect(cancelBtn?.disabled).toBe(true);
      expect(card.textContent).toContain("Cancelling…");

      await act(async () => {
        resolveInterrupt?.({ _tag: "Success" });
      });

      // Once the intake chat stops/interrupts, the card clears and the empty state returns.
      fixture.projectThreads = [
        {
          id: intakeThreadId,
          title: "Auto: Fix mobile keyboard overlap",
          createdAt: "2026-12-10T11:59:30.000Z",
          archivedAt: null,
          session: { status: "stopped", activeTurnId: null },
          latestTurn: {
            state: "interrupted",
            startedAt: "2026-12-10T11:59:30.000Z",
            completedAt: "2026-12-10T11:59:45.000Z",
          },
          pendingWork: null,
          backgroundTasks: null,
          latestToolSummary: null,
        },
      ];
      await render();

      expect(container.querySelectorAll('[data-slot="vibe-auto-intake-card"]')).toHaveLength(0);
      expect(container.textContent).toContain("Queue is empty");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("resets Auto-route cancelling state when a queued request takes over the reused chat without an idle gap", async () => {
    const sharedThreadId = `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}` as ThreadId;
    const run1 = {
      intakeId: "intake-run-1",
      projectId: PROJECT_ID,
      prompt: "First active request",
      attachments: [],
      keepWorktree: null,
      modelSelection: null,
      threadId: sharedThreadId,
      threadExists: true,
      status: "running",
      failureKind: null,
      failureMessage: null,
      routedOutcome: null,
      routedItemId: null,
      routedThreadId: null,
      createdAt: "2026-12-10T11:59:00.000Z",
      updatedAt: "2026-12-10T11:59:00.000Z",
    } as const;
    const run2Queued = {
      ...run1,
      intakeId: "intake-run-2",
      prompt: "Second queued request",
      status: "queued",
      createdAt: "2026-12-10T11:59:10.000Z",
      updatedAt: "2026-12-10T11:59:10.000Z",
    } as const;

    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ status: "running", items: [] }),
      activeAutoIntakeRuns: [run1, run2Queued],
    } as never);
    fixture.projectThreads = [
      {
        id: sharedThreadId,
        title: "Auto-route chat",
        createdAt: "2026-12-10T11:59:00.000Z",
        archivedAt: null,
        session: { status: "running", activeTurnId: "turn-1" },
        latestTurn: {
          state: "running",
          startedAt: "2026-12-10T11:59:00.000Z",
          completedAt: null,
        },
        pendingWork: null,
        backgroundTasks: null,
        latestToolSummary: null,
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const activeCard1 = container.querySelector<HTMLElement>(
        '[data-slot="vibe-auto-intake-card"]',
      );
      expect(activeCard1?.textContent).toContain("First active request");
      expect(container.querySelectorAll('[data-slot="vibe-queued-auto-intake-card"]')).toHaveLength(
        1,
      );

      // Cancel Run 1 -> switches Run 1's card into Cancelling…
      const cancelBtn1 = activeCard1?.querySelector<HTMLButtonElement>(
        'button[aria-label^="Cancel Auto-route:"]',
      );
      await act(async () => {
        cancelBtn1?.click();
      });
      expect(activeCard1?.textContent).toContain("Cancelling…");

      // Run 2 immediately takes over the exact same reused thread.id without any idle gap.
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ status: "running", items: [] }),
        activeAutoIntakeRuns: [{ ...run2Queued, status: "running" }],
      } as never);
      fixture.projectThreads = [
        {
          id: sharedThreadId,
          title: "Auto-route chat",
          createdAt: "2026-12-10T11:59:00.000Z",
          archivedAt: null,
          session: { status: "running", activeTurnId: "turn-2" },
          latestTurn: {
            state: "running",
            startedAt: "2026-12-10T11:59:20.000Z",
            completedAt: null,
          },
          pendingWork: null,
          backgroundTasks: null,
          latestToolSummary: null,
        },
      ];
      await render();

      const activeCard2 = container.querySelector<HTMLElement>(
        '[data-slot="vibe-auto-intake-card"]',
      );
      expect(activeCard2?.textContent).toContain("Second queued request");
      expect(activeCard2?.textContent).not.toContain("Cancelling…");
      const steerBtn2 = activeCard2?.querySelector<HTMLButtonElement>(
        'button[aria-label^="Steer Auto-route:"]',
      );
      const cancelBtn2 = activeCard2?.querySelector<HTMLButtonElement>(
        'button[aria-label^="Cancel Auto-route:"]',
      );
      expect(steerBtn2?.disabled).toBe(false);
      expect(cancelBtn2?.disabled).toBe(false);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("re-enables Cancel on interrupt failure and supports remote environment boards without interfering with regular queue ordering", async () => {
    const remoteEnvId = "env-remote-2" as EnvironmentId;
    const intakeThreadId = `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}:rem789` as ThreadId;
    fixture.configs = new Map([
      [remoteEnvId, { providers: [], environment: { label: "Remote Studio" } }],
    ]);
    fixture.projects = [
      {
        environmentId: remoteEnvId,
        id: PROJECT_ID,
        title: "Acme Remote",
        workspaceRoot: "/Users/me/acme-remote",
        defaultModelSelection: null,
      },
    ];
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        status: "running",
        items: [
          { ...makeItem("item-q1", "queued"), title: "First queued task", position: 1 },
          { ...makeItem("item-q2", "queued"), title: "Second queued task", position: 2 },
        ],
      }),
    );
    fixture.projectThreads = [
      {
        id: intakeThreadId,
        title: "Auto: Triage remote crash",
        createdAt: "2026-12-10T11:59:50.000Z",
        archivedAt: null,
        session: null,
        latestTurn: null,
        pendingWork: { state: "pending" },
        backgroundTasks: null,
        latestToolSummary: null,
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render(remoteEnvId);

      // Open-chat link encodes the remote environmentId.
      const card = container.querySelector<HTMLElement>('[data-slot="vibe-auto-intake-card"]')!;
      expect(card).not.toBeNull();
      expect(card.textContent).toContain("Starting…");
      expect(card.textContent).toContain("Triage remote crash");
      const openLink = card.querySelector<HTMLAnchorElement>("a")!;
      expect(JSON.parse(openLink.getAttribute("data-params") ?? "{}")).toEqual({
        environmentId: remoteEnvId,
        threadId: intakeThreadId,
      });

      // Regular Queue count stays at 2 (unaffected by the active Auto-route card).
      const queueTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (tab) => tab.textContent?.includes("Queue"),
      );
      expect(queueTab?.textContent).toContain("2");

      // Reordering regular queued items works cleanly with optimistic order alongside active Auto-route cards.
      const queuedCardOrder = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('button[id^="vibe-item-card-"]'),
        ).map((el) => el.id);
      expect(queuedCardOrder()).toEqual(["vibe-item-card-item-q1", "vibe-item-card-item-q2"]);
      const reorderTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Reorder or move Second queued task"]',
      );
      expect(reorderTrigger).not.toBeNull();
      await act(async () => reorderTrigger!.click());
      const moveTop = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes("Move to top"));
      expect(moveTop).toBeDefined();
      await act(async () => moveTop!.click());
      expect(fixture.moveItem).toHaveBeenCalledWith({
        environmentId: remoteEnvId,
        input: { itemId: "item-q2", beforeItemId: "item-q1" },
      });
      expect(queuedCardOrder()).toEqual(["vibe-item-card-item-q2", "vibe-item-card-item-q1"]);
      expect(container.querySelectorAll('[data-slot="vibe-auto-intake-card"]')).toHaveLength(1);

      // A failed Cancel dispatches against the remote environment without turnId (pending launch)
      // and restores the Cancel button so the user can retry.
      fixture.interruptTurn.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("Remote unreachable")),
      });
      const cancelBtn = card.querySelector<HTMLButtonElement>(
        'button[aria-label^="Cancel Auto-route:"]',
      )!;
      await act(async () => {
        cancelBtn.click();
      });

      expect(fixture.interruptTurn).toHaveBeenCalledWith({
        environmentId: remoteEnvId,
        input: { threadId: intakeThreadId },
      });
      expect(cancelBtn.disabled).toBe(false);
      expect(cancelBtn.textContent).toContain("Cancel");

      // Stale backgroundTasks expiration clears the card on minute ticks.
      fixture.projectThreads = [
        {
          id: intakeThreadId,
          title: "Auto: Triage remote crash",
          createdAt: "2026-12-10T11:59:50.000Z",
          archivedAt: null,
          session: { status: "ready", activeTurnId: null },
          latestTurn: {
            state: "completed",
            startedAt: "2026-12-10T11:59:50.000Z",
            completedAt: "2026-12-10T11:59:55.000Z",
          },
          pendingWork: null,
          backgroundTasks: {
            count: 1,
            startedAt: "2026-12-10T11:59:55.000Z",
            lastActivityAt: "2026-12-10T11:59:55.000Z",
          },
          latestToolSummary: null,
        },
      ];
      await render(remoteEnvId);
      expect(container.querySelectorAll('[data-slot="vibe-auto-intake-card"]')).toHaveLength(1);

      fixture.nowMs += 60 * 60_000;
      await render(remoteEnvId);
      expect(container.querySelectorAll('[data-slot="vibe-auto-intake-card"]')).toHaveLength(0);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("clears the pending indicator and shows a neutral cancelled state on cancel without turning into an Auto-route failed card", async () => {
    const sharedThreadId = `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}` as ThreadId;
    const activeRun = {
      intakeId: "intake-cancel-board" as VibeAutoIntakeRunId,
      projectId: PROJECT_ID,
      prompt: "Route that user will cancel",
      attachments: [],
      keepWorktree: null,
      modelSelection: null,
      threadId: sharedThreadId,
      threadExists: true,
      status: "running" as const,
      failureKind: null,
      failureMessage: null,
      routedOutcome: null,
      routedItemId: null,
      routedThreadId: null,
      createdAt: "2026-12-10T11:59:00.000Z" as IsoDateTime,
      updatedAt: "2026-12-10T11:59:00.000Z" as IsoDateTime,
    };
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({ status: "running", items: [] }),
      activeAutoIntakeRuns: [activeRun],
    } as never);
    fixture.projectThreads = [
      {
        id: sharedThreadId,
        title: "Auto-route chat",
        createdAt: "2026-12-10T11:59:00.000Z",
        archivedAt: null,
        session: { status: "running", activeTurnId: "turn-cancel-1" },
        latestTurn: {
          state: "running",
          startedAt: "2026-12-10T11:59:00.000Z",
          completedAt: null,
        },
        pendingWork: null,
        backgroundTasks: null,
        latestToolSummary: null,
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      const activeCard = container.querySelector<HTMLElement>(
        '[data-slot="vibe-auto-intake-card"]',
      )!;
      expect(activeCard).not.toBeNull();
      expect(activeCard.getAttribute("data-status")).toBe("active");
      expect(activeCard.querySelector(".bg-sky-500")).not.toBeNull();
      const queueTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (tab) => tab.textContent?.includes("Queue"),
      );
      expect(queueTab?.querySelector("span.rounded-full")).not.toBeNull();

      // Click Cancel -> optimistic cancelling clears pending dot on both card and Queue tab.
      const cancelBtn = activeCard.querySelector<HTMLButtonElement>(
        'button[aria-label^="Cancel Auto-route:"]',
      )!;
      await act(async () => {
        cancelBtn.click();
      });
      expect(activeCard.getAttribute("data-status")).toBe("cancelling");
      expect(activeCard.querySelector(".bg-sky-500")).toBeNull();
      expect(queueTab?.querySelector("span.rounded-full")).toBeNull();

      // Server persists status="cancelled" while provider session is still tearing down.
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ status: "running", items: [] }),
        cancelledAutoIntakeRuns: [{ ...activeRun, status: "cancelled" as const }],
      } as never);
      await render();

      const cancelledCard = container.querySelector<HTMLElement>(
        '[data-slot="vibe-auto-intake-card"]',
      )!;
      expect(cancelledCard).not.toBeNull();
      expect(cancelledCard.getAttribute("data-status")).toBe("cancelled");
      expect(cancelledCard.querySelector(".bg-sky-500")).toBeNull();
      expect(cancelledCard.textContent).toContain("Route that user will cancel");
      expect(cancelledCard.textContent).not.toContain("Auto-route chat");
      expect(cancelledCard.textContent).toContain("Cancelled");
      expect(cancelledCard.textContent).not.toContain("Auto-route failed");
      expect(cancelledCard.textContent).not.toContain("Retry");
      expect(container.querySelectorAll('[data-slot="vibe-failed-auto-intake-card"]')).toHaveLength(
        0,
      );

      // Once provider teardown settles, the card clears cleanly with zero failure cards.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ status: "running", items: [] }) as never,
      );
      fixture.projectThreads = [
        {
          id: sharedThreadId,
          title: "Auto-route chat",
          createdAt: "2026-12-10T11:59:00.000Z",
          archivedAt: null,
          session: { status: "stopped", activeTurnId: null },
          latestTurn: {
            state: "completed",
            startedAt: "2026-12-10T11:59:00.000Z",
            completedAt: "2026-12-10T11:59:05.000Z",
          },
          pendingWork: null,
          backgroundTasks: null,
          latestToolSummary: null,
        },
      ];
      await render();
      expect(container.querySelectorAll('[data-slot="vibe-auto-intake-card"]')).toHaveLength(0);
      expect(container.querySelectorAll('[data-slot="vibe-failed-auto-intake-card"]')).toHaveLength(
        0,
      );
      expect(queueTab?.querySelector("span.rounded-full")).toBeNull();

      // Genuine uncancelled no_routing_result failure still renders the red error card and Retry controls.
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ status: "running", items: [] }),
        autoIntakeRuns: [
          {
            ...activeRun,
            intakeId: "intake-real-fail" as VibeAutoIntakeRunId,
            prompt: "Uncancelled route with no item",
            status: "failed" as const,
            failureKind: "no_routing_result" as const,
            failureMessage:
              "Auto-route finished without creating or matching a Vibe item. Open the chat for details, or retry or edit your request.",
          },
        ],
      } as never);
      await render();
      const failedCard = container.querySelector<HTMLElement>(
        '[data-slot="vibe-failed-auto-intake-card"]',
      );
      expect(failedCard).not.toBeNull();
      expect(failedCard?.textContent).toContain("Auto-route failed");
      expect(failedCard?.textContent).toContain("Uncancelled route with no item");
      expect(failedCard?.textContent).toContain("Retry");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("applies unified toolbar sizing, radius, and border classes across desktop and mobile Vibe board header controls", async () => {
    const buildScript = {
      id: "build",
      name: "Build & Relaunch Release",
      command: "pnpm build",
      icon: "play" as const,
      runOnWorktreeCreate: false,
    };
    fixture.projects = [
      {
        environmentId: ENV_ID,
        id: PROJECT_ID,
        title: "Acme",
        workspaceRoot: "/Users/me/acme",
        defaultModelSelection: null,
        scripts: [buildScript],
      },
    ];
    fixture.vcsStatusByScope.set(`${ENV_ID}:/Users/me/acme`, {
      isRepo: true,
      refName: "main",
      isDefaultRef: true,
      hasUpstream: true,
      hasPrimaryRemote: true,
      aheadCount: 4,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      pr: null,
    });
    const untaggedItem = makeItem("untagged-1", "queued");
    const taggedItem: VibeItem = {
      ...makeItem("tagged-1", "queued"),
      itemType: "feature",
      priority: "medium",
      tags: ["ui"],
    };
    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({
        status: "running",
        usesWorktrees: true,
        releaseApproval: "auto",
        items: [untaggedItem, taggedItem],
      }),
      repositoryRoot: "/Users/me/acme",
      steering: {
        active: false,
        threadId: `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:done-1` as ThreadId,
        startedAt: "2026-12-10T12:00:00.000Z" as IsoDateTime,
        promptSummary: "Prioritize urgent fixes",
      },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const header = container.querySelector<HTMLElement>("header")!;
      const summaryBar = container.querySelector<HTMLElement>(
        '[data-slot="vibe-board-summary-bar"]',
      )!;
      const summaryConfig = summaryBar.querySelector<HTMLElement>(
        '[data-slot="vibe-board-summary-config"]',
      )!;
      const summaryTools = summaryBar.querySelector<HTMLElement>(
        '[data-slot="vibe-board-summary-tools"]',
      )!;

      // Configuration and utility tools live once in the summary bar, not in the desktop header.
      expect(header.querySelector('[aria-label="Concurrent agents"]')).toBeNull();
      expect(header.querySelector('[aria-label="Target grade"]')).toBeNull();
      expect(header.querySelector('button[aria-label="Auto-tag untagged items"]')).toBeNull();
      expect(header.querySelector('[data-slot="vibe-workspace-mode-badge"]')).toBeNull();

      const modelsToggle = summaryConfig.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-models-toggle"]',
      )!;
      const agentsSelect = summaryConfig.querySelector<HTMLElement>(
        '[aria-label="Concurrent agents"]',
      )!;
      const gradeSelect = summaryConfig.querySelector<HTMLElement>('[aria-label="Target grade"]')!;
      const steerBtn = summaryTools.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-steer-button"]',
      )!;
      expect(
        summaryTools.querySelector('[data-testid="vibe-board-steering-chat-link"]'),
      ).toBeNull();
      expect(summaryTools.querySelector('button[aria-label="Auto-tag untagged items"]')).toBeNull();
      const filterToggle = summaryTools.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-filter-toggle"]',
      )!;
      const gitInfoChip = header.querySelector<HTMLElement>('[data-slot="vibe-git-info-chip"]')!;
      const releaseBtn = header.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-desktop-release-button"]',
      )!;
      expect(
        header.querySelectorAll('[data-testid="vibe-board-desktop-release-button"]'),
      ).toHaveLength(1);
      const pauseBtn = [...header.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.getAttribute("aria-label") === "Pause Vibe board",
      )!;
      const newItemBtn = [...header.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent?.trim() === "New item",
      )!;

      for (const control of [modelsToggle, agentsSelect, gradeSelect, steerBtn, filterToggle]) {
        expect(control.className).toContain("h-7");
        expect(control.className).toContain("rounded-[10px]");
        expect(control.className).toContain("border-[var(--line-strong)]");
        expect(control.className).not.toContain("h-8");
        expect(control.className).not.toContain("border-zinc-500");
      }

      expect(gitInfoChip.className).toContain("h-7");
      expect(gitInfoChip.className).toContain("rounded-[10px]");
      expect(gitInfoChip.className).toContain("border-[var(--line-strong)]");

      for (const btn of [releaseBtn, pauseBtn]) {
        expect(btn.className).toContain("h-7");
        expect(btn.className).toContain("rounded-[10px]");
        expect(btn.className).toContain("border-[var(--line-strong)]");
      }

      expect(newItemBtn.className).toContain("h-7");
      expect(newItemBtn.className).toContain("rounded-[10px]");
      expect(newItemBtn.className).toContain("bg-primary");
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry verifies unified heights, 1px borders, border colors, split dividers, and corner radii across desktop (light & dark), Release states, and mobile controls",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const buildScript = {
        id: "build",
        name: "Build & Relaunch Release",
        command: "pnpm build",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      fixture.projects = [
        {
          environmentId: ENV_ID,
          id: PROJECT_ID,
          title: "Acme",
          workspaceRoot: "/Users/me/acme",
          defaultModelSelection: null,
          scripts: [buildScript],
        },
      ];
      fixture.vcsStatusByScope.set(`${ENV_ID}:/Users/me/acme`, {
        isRepo: true,
        refName: "main",
        isDefaultRef: true,
        hasUpstream: true,
        hasPrimaryRemote: true,
        aheadCount: 487,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        pr: null,
      });

      const untaggedItem = makeItem("untagged-1", "queued");
      const taggedItem: VibeItem = {
        ...makeItem("tagged-1", "queued"),
        itemType: "feature",
        priority: "medium",
        tags: ["ui"],
      };
      const baseSnapshot = {
        ...makeSnapshot({
          status: "running",
          usesWorktrees: true,
          releaseApproval: "auto",
          items: [untaggedItem, taggedItem],
        }),
        repositoryRoot: "/Users/me/acme",
        steering: {
          active: false,
          threadId: `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:done-1` as ThreadId,
          startedAt: "2026-12-10T12:00:00.000Z" as IsoDateTime,
          promptSummary: "Prioritize urgent fixes",
        },
      };
      fixture.boardResult = AsyncResult.success(baseSnapshot);

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const wasDark = document.documentElement.classList.contains("dark");
      document.documentElement.classList.add("no-transitions");
      try {
        // Wide desktop viewport (1600x900) so all labels, Git chip, split-button dividers, and utility bar controls render on one row each.
        await page.viewport(1600, 900);

        for (const isDark of [false, true]) {
          document.documentElement.classList.toggle("dark", isDark);
          const themeLabel = isDark ? "dark" : "light";
          fixture.boardResult = AsyncResult.success(baseSnapshot);
          await render();

          const header = container.querySelector<HTMLElement>("header")!;
          const summaryBar = container.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-bar"]',
          )!;
          const summaryConfig = summaryBar.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-config"]',
          )!;
          const summaryTools = summaryBar.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-tools"]',
          )!;
          const modelsToggle = summaryConfig.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-models-toggle"]',
          )!;
          const agentsSelect = summaryConfig.querySelector<HTMLElement>(
            '[aria-label="Concurrent agents"]',
          )!;
          const gradeSelect = summaryConfig.querySelector<HTMLElement>(
            '[aria-label="Target grade"]',
          )!;
          const steerBtn = summaryTools.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-steer-button"]',
          )!;
          expect(
            summaryTools.querySelector('[data-testid="vibe-board-steering-chat-link"]'),
          ).toBeNull();
          expect(
            summaryTools.querySelector('button[aria-label="Auto-tag untagged items"]'),
          ).toBeNull();
          const filterToggle = summaryTools.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-filter-toggle"]',
          )!;
          const runScriptBtn = header.querySelector<HTMLButtonElement>(
            'button[aria-label="Run Build & Relaunch Release"]',
          )!;
          const scriptActionsBtn = header.querySelector<HTMLButtonElement>(
            'button[aria-label="Script actions"]',
          )!;
          const scriptDivider = header.querySelector<HTMLElement>(
            '[aria-label="Project scripts"] [data-slot="separator"]',
          )!;
          const gitInfoChip = header.querySelector<HTMLElement>(
            '[data-slot="vibe-git-info-chip"]',
          )!;
          const pushBtn = [
            ...header.querySelectorAll<HTMLButtonElement>('[aria-label="Git actions"] button'),
          ].find((b) => b.textContent?.includes("Push"))!;
          const gitOptionsBtn = header.querySelector<HTMLButtonElement>(
            'button[aria-label="Git action options"]',
          )!;
          const gitDivider = header.querySelector<HTMLElement>(
            '[aria-label="Git actions"] [data-slot="separator"]',
          )!;
          const releaseBtn = header.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-desktop-release-button"]',
          )!;
          expect(
            header.querySelectorAll('[data-testid="vibe-board-desktop-release-button"]'),
          ).toHaveLength(1);
          const pauseBtn = [...header.querySelectorAll<HTMLButtonElement>("button")].find(
            (b) => b.getAttribute("aria-label") === "Pause Vibe board",
          )!;
          const newItemBtn = [...header.querySelectorAll<HTMLButtonElement>("button")].find(
            (b) => b.textContent?.trim() === "New item",
          )!;

          const headerDesktopControls = [
            runScriptBtn,
            scriptActionsBtn,
            gitInfoChip,
            pushBtn,
            gitOptionsBtn,
            releaseBtn,
            pauseBtn,
            newItemBtn,
          ];
          const summaryBarControls = [
            modelsToggle,
            agentsSelect,
            gradeSelect,
            steerBtn,
            filterToggle,
          ];
          const allDesktopControls = [...headerDesktopControls, ...summaryBarControls];
          const outlinedControls = [
            modelsToggle,
            agentsSelect,
            gradeSelect,
            steerBtn,
            filterToggle,
            runScriptBtn,
            scriptActionsBtn,
            gitInfoChip,
            pushBtn,
            gitOptionsBtn,
            releaseBtn,
            pauseBtn,
          ];

          const expectedHeight = 28;
          const headerCenterY =
            runScriptBtn.getBoundingClientRect().top +
            runScriptBtn.getBoundingClientRect().height / 2;
          const summaryCenterY =
            modelsToggle.getBoundingClientRect().top +
            modelsToggle.getBoundingClientRect().height / 2;
          const expectedBorderColor = isDark ? "rgba(255, 255, 255, 0.38)" : "rgba(0, 0, 0, 0.46)";
          expect(getComputedStyle(runScriptBtn).borderTopColor, `${themeLabel} baseline`).toBe(
            expectedBorderColor,
          );

          // Left config group sits strictly left of right board tools group on the summary bar.
          expect(gradeSelect.getBoundingClientRect().right).toBeLessThan(
            steerBtn.getBoundingClientRect().left,
          );

          // Every desktop control shares the exact 28px height and clean single-row alignment within its bar.
          for (const control of allDesktopControls) {
            const rect = control.getBoundingClientRect();
            expect(
              Math.abs(rect.height - expectedHeight),
              `${themeLabel} height for ${control.getAttribute("aria-label") ?? control.textContent}`,
            ).toBeLessThanOrEqual(0.5);
          }
          for (const control of headerDesktopControls) {
            const rect = control.getBoundingClientRect();
            const centerY = rect.top + rect.height / 2;
            expect(
              Math.abs(centerY - headerCenterY),
              `${themeLabel} header vertical alignment for ${control.getAttribute("aria-label") ?? control.textContent}`,
            ).toBeLessThanOrEqual(1);
          }
          for (const control of summaryBarControls) {
            const rect = control.getBoundingClientRect();
            const centerY = rect.top + rect.height / 2;
            expect(
              Math.abs(centerY - summaryCenterY),
              `${themeLabel} summary bar vertical alignment for ${control.getAttribute("aria-label") ?? control.textContent}`,
            ).toBeLessThanOrEqual(1);
          }

          // Every outlined control across both bars shares 1px border width and the exact same border color.
          for (const control of outlinedControls) {
            const style = getComputedStyle(control);
            expect(style.borderTopWidth, `${themeLabel} borderTopWidth`).toBe("1px");
            expect(style.borderBottomWidth, `${themeLabel} borderBottomWidth`).toBe("1px");
            expect(style.borderTopColor, `${themeLabel} borderTopColor`).toBe(expectedBorderColor);
          }

          // Split-button vertical dividers are 1px wide and match the shared outer border color.
          for (const divider of [scriptDivider, gitDivider]) {
            const style = getComputedStyle(divider);
            expect(divider.getBoundingClientRect().width, `${themeLabel} divider width`).toBe(1);
            expect(style.backgroundColor, `${themeLabel} divider color`).toBe(expectedBorderColor);
          }

          // Standalone controls across header and summary bar all share the same 10px radius.
          for (const control of [
            modelsToggle,
            agentsSelect,
            gradeSelect,
            steerBtn,
            filterToggle,
            gitInfoChip,
            releaseBtn,
            pauseBtn,
            newItemBtn,
          ]) {
            expect(getComputedStyle(control).borderTopLeftRadius, `${themeLabel} radius`).toBe(
              "10px",
            );
          }
          expect(getComputedStyle(runScriptBtn).borderTopLeftRadius).toBe("10px");
          expect(getComputedStyle(scriptActionsBtn).borderTopRightRadius).toBe("10px");
          expect(getComputedStyle(pushBtn).borderTopLeftRadius).toBe("10px");
          expect(getComputedStyle(gitOptionsBtn).borderTopRightRadius).toBe("10px");

          // Semantic accent on + New item is preserved (non-transparent primary fill).
          expect(getComputedStyle(newItemBtn).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

          // Active Release states (deploy failed, ready count, active deploy) and Resume (paused)
          // preserve semantic accents while keeping the exact 28px height and 10px radius.
          const readyItem: VibeItem = {
            ...makeItem("ready-1", "ready-to-release"),
            workspaceKind: "worktree",
            branch: "vibe/ready-1",
            baseBranch: "main",
            repositoryRoot: "/Users/me/acme",
            mergedCommit: null,
          };
          for (const [stateName, stateSnapshot] of [
            ["deploy-failed", { ...baseSnapshot, failedDeployCount: 1, activeDeployCount: 0 }],
            ["ready-count", { ...baseSnapshot, items: [untaggedItem, readyItem] }],
            ["deploying", { ...baseSnapshot, activeDeployCount: 1, failedDeployCount: 0 }],
            [
              "paused",
              {
                ...baseSnapshot,
                board: { ...baseSnapshot.board, status: "paused" as const },
              },
            ],
          ] as const) {
            fixture.boardResult = AsyncResult.success(stateSnapshot);
            await render();
            const currentHeader = container.querySelector<HTMLElement>("header")!;
            const currentRelease = currentHeader.querySelector<HTMLButtonElement>(
              '[data-testid="vibe-board-desktop-release-button"]',
            )!;
            const currentPauseOrResume = [
              ...currentHeader.querySelectorAll<HTMLButtonElement>("button"),
            ].find(
              (b) =>
                b.getAttribute("aria-label") === "Pause Vibe board" ||
                b.getAttribute("aria-label") === "Resume Vibe board",
            )!;
            expect(
              Math.abs(currentRelease.getBoundingClientRect().height - 28),
              `${themeLabel} ${stateName} Release height`,
            ).toBeLessThanOrEqual(0.5);
            expect(getComputedStyle(currentRelease).borderTopLeftRadius).toBe("10px");
            expect(
              Math.abs(currentPauseOrResume.getBoundingClientRect().height - 28),
              `${themeLabel} ${stateName} Pause/Resume height`,
            ).toBeLessThanOrEqual(0.5);
            expect(getComputedStyle(currentPauseOrResume).borderTopLeftRadius).toBe("10px");

            if (stateName === "deploy-failed") {
              expect(currentRelease.textContent).toContain("Deploy failed");
              expect(getComputedStyle(currentRelease).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
            } else if (stateName === "ready-count") {
              expect(currentRelease.textContent).toContain("1");
              expect(getComputedStyle(currentRelease).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
            } else if (stateName === "deploying") {
              expect(getComputedStyle(currentRelease).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
            } else if (stateName === "paused") {
              expect(currentPauseOrResume.textContent).toContain("Resume");
              expect(getComputedStyle(currentPauseOrResume).backgroundColor).not.toBe(
                "rgba(0, 0, 0, 0)",
              );
            }
          }
        }

        // Standard sidebar-open desktop pane (1280px viewport with 288px sidebar -> 992px pane):
        // primary header stays single-row even with project scripts, Git chip, Git actions, Release, Pause, and New item.
        document.documentElement.classList.remove("dark");
        fixture.boardResult = AsyncResult.success(baseSnapshot);
        await page.viewport(1280, 800);
        container.style.width = "992px";
        await render();
        {
          const paneHeader = container.querySelector<HTMLElement>("header")!;
          const paneSummaryBar = container.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-bar"]',
          )!;
          expect(paneHeader.scrollWidth).toBeLessThanOrEqual(paneHeader.clientWidth);
          expect(paneSummaryBar.scrollWidth).toBeLessThanOrEqual(paneSummaryBar.clientWidth);
          expect(paneHeader.getBoundingClientRect().height).toBeLessThanOrEqual(56);
          const paneHeading = paneHeader.querySelector<HTMLElement>("h1")!;
          const paneStatus = paneHeader.querySelector<HTMLElement>(
            '[data-testid="vibe-board-status-badge"]',
          )!;
          const paneGitChip = paneHeader.querySelector<HTMLElement>(
            '[data-slot="vibe-git-info-chip"]',
          )!;
          const paneRelease = paneHeader.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-desktop-release-button"]',
          )!;
          const panePause = [...paneHeader.querySelectorAll<HTMLButtonElement>("button")].find(
            (b) => b.getAttribute("aria-label") === "Pause Vibe board",
          )!;
          const paneNew = [...paneHeader.querySelectorAll<HTMLButtonElement>("button")].find(
            (b) => b.textContent?.trim() === "New item",
          )!;
          const paneRowCenterY =
            paneHeading.getBoundingClientRect().top +
            paneHeading.getBoundingClientRect().height / 2;
          for (const el of [paneStatus, paneGitChip, paneRelease, panePause, paneNew]) {
            const rect = el.getBoundingClientRect();
            expect(
              Math.abs(rect.top + rect.height / 2 - paneRowCenterY),
              `992px header single-row alignment for ${el.getAttribute("aria-label") ?? el.textContent}`,
            ).toBeLessThanOrEqual(2);
          }
        }
        container.style.width = "";

        // Narrow desktop widths (md=768px and 1024px): summary bar stays free of horizontal overflow and retired Auto-tag stays absent.
        document.documentElement.classList.remove("dark");
        fixture.boardResult = AsyncResult.success(baseSnapshot);
        for (const desktopWidth of [768, 1024]) {
          await page.viewport(desktopWidth, 800);
          await render();
          const narrowDesktopHeader = container.querySelector<HTMLElement>("header")!;
          const narrowSummaryBar = container.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-bar"]',
          )!;
          expect(narrowDesktopHeader.scrollWidth).toBeLessThanOrEqual(
            narrowDesktopHeader.clientWidth,
          );
          expect(narrowSummaryBar.scrollWidth).toBeLessThanOrEqual(narrowSummaryBar.clientWidth);
          expect(
            narrowSummaryBar.querySelector('button[aria-label="Auto-tag untagged items"]'),
          ).toBeNull();
        }

        // Mobile viewport (375x812): single-row header controls stay proportional (28px, never 44px)
        // and consolidated mobile three-dots menu controls share unified height and border color.
        await page.viewport(375, 812);
        await render();

        const mobileHeader = container.querySelector<HTMLElement>("header")!;
        const mobileStatusLight = mobileHeader.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-status-light"]',
        )!;
        const mobileMenuBtn = mobileHeader.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-mobile-menu-toggle"]',
        )!;
        for (const control of [mobileStatusLight, mobileMenuBtn]) {
          expect(Math.abs(control.getBoundingClientRect().height - 28)).toBeLessThanOrEqual(0.5);
        }

        // Open mobile three-dots menu and confirm board settings + project controls stay compact (28px, never inflated to 44px).
        await act(async () => mobileMenuBtn.click());
        const mobileMenu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
        const mobileActionsBtn = mobileMenu.querySelector<HTMLButtonElement>(
          'button[aria-label="Actions"]',
        )!;
        const mobileGitBtn = mobileMenu.querySelector<HTMLButtonElement>(
          'button[aria-label="Git actions"]',
        )!;
        const mobileAgentsSelect = mobileMenu.querySelector<HTMLElement>(
          '[aria-label="Concurrent agents"]',
        )!;
        const mobileGradeSelect = mobileMenu.querySelector<HTMLElement>(
          '[aria-label="Target grade"]',
        )!;
        const mobileAutoDequeueSwitch = mobileMenu.querySelector<HTMLElement>(
          'button[role="switch"][aria-label="Toggle automatic dequeue"]',
        )!;
        const { userEvent } = await import("vite-plus/test/browser");
        await userEvent.unhover(mobileAutoDequeueSwitch);
        const menuBorderColor = getComputedStyle(mobileAgentsSelect).borderTopColor;
        for (const control of [
          mobileActionsBtn,
          mobileGitBtn,
          mobileAgentsSelect,
          mobileGradeSelect,
          mobileAutoDequeueSwitch,
        ]) {
          expect(Math.abs(control.getBoundingClientRect().height - 28)).toBeLessThanOrEqual(0.5);
          expect(getComputedStyle(control).borderTopWidth).toBe("1px");
          expect(getComputedStyle(control).borderTopColor).toBe(menuBorderColor);
        }
      } finally {
        document.documentElement.classList.remove("no-transitions");
        document.documentElement.classList.toggle("dark", wasDark);
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry verifies mobile card workflow chat links, Chats menu, More tools drawer, and desktop layout without overflow",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const reviewingItem: VibeItem = {
        ...makeItem("review-item", "reviewing"),
        title: "Polish mobile navigation and declutter workflow chrome",
        description: "Improve phone readability and add direct links to review and release chats.",
        priority: "high",
        itemType: "feature",
        tags: ["mobile", "ui", "ux"],
        workerThreadId: "vibe-item:builder-review" as ThreadId,
        advisorThreadId: "vibe-advisor:advisor-review" as ThreadId,
        releaseThreadId: "vibe-release:release-review" as ThreadId,
        reviewRound: 2,
        branch: "vibe/polish-mobile-nav-1234",
      };
      const mergingItem: VibeItem = {
        ...makeItem("merge-item", "merging"),
        title: "Ship decluttered mobile headers",
        workerThreadId: "vibe-item:builder-merge" as ThreadId,
        releaseThreadId: "vibe-release:release-merge" as ThreadId,
        reviewRound: 1,
      };
      const review: VibeReview = {
        reviewId: "rev-2" as VibeReview["reviewId"],
        itemId: reviewingItem.itemId,
        round: 2,
        reviewerThreadId: "vibe-review:round-2" as ThreadId,
        status: "running",
        targetGrade: "A",
        grades: [],
        summary: null,
        reviewedCommit: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        completedAt: null,
      };
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [reviewingItem, mergingItem],
          reviews: [review],
        }),
      );

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const wasDark = document.documentElement.classList.contains("dark");
      document.documentElement.classList.add("no-transitions");
      try {
        document.documentElement.classList.remove("dark");
        await page.viewport(375, 812);
        await render();
        const inReviewTab = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        ).find((tab) => tab.textContent?.includes("In review"))!;
        await act(async () => inReviewTab.click());

        const chatStrip = container.querySelector<HTMLElement>(
          '[data-slot="vibe-card-workflow-chats"]',
        )!;
        const card = chatStrip.closest<HTMLElement>("div.group")!;
        const cardRect = card.getBoundingClientRect();
        const primaryLink = chatStrip.querySelector<HTMLAnchorElement>("a")!;
        const menuTrigger = chatStrip.querySelector<HTMLButtonElement>(
          'button[aria-label="All workflow chats for Polish mobile navigation and declutter workflow chrome"]',
        )!;
        const steerButton = card.querySelector<HTMLButtonElement>(
          'button[aria-label="Steer Polish mobile navigation and declutter workflow chrome"]',
        )!;
        const stopButton = card.querySelector<HTMLButtonElement>(
          'button[aria-label="Stop Polish mobile navigation and declutter workflow chrome"]',
        )!;
        for (const control of [primaryLink, menuTrigger, steerButton, stopButton]) {
          const rect = control.getBoundingClientRect();
          expect(Math.abs(rect.height - 24)).toBeLessThanOrEqual(1);
          expect(rect.left).toBeGreaterThanOrEqual(cardRect.left - 0.5);
          expect(rect.right).toBeLessThanOrEqual(cardRect.right + 0.5);
        }
        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

        await act(async () => menuTrigger.click());
        const menuItems = Array.from(
          document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).map((el) => el.textContent?.trim());
        expect(menuItems.some((text) => text?.includes("Builder chat"))).toBe(true);
        expect(menuItems.some((text) => text?.includes("Advisor chat"))).toBe(true);
        expect(menuItems.some((text) => text?.includes("Review chat (R2)"))).toBe(true);
        expect(menuItems.some((text) => text?.includes("Merge chat"))).toBe(true);

        await act(async () => menuTrigger.click());
        document.documentElement.classList.add("dark");
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-menu-toggle"]')!
            .click(),
        );
        expect(document.querySelector("#vibe-board-mobile-menu")).not.toBeNull();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

        await page.viewport(1280, 800);
        await render();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
      } finally {
        document.documentElement.classList.remove("no-transitions");
        document.documentElement.classList.toggle("dark", wasDark);
        await unmount();
        container.remove();
      }
    },
  );

  it("surfaces direct 1-tap active workflow chat links and a Chats menu on Vibe item cards", async () => {
    const reviewingItem: VibeItem = {
      ...makeItem("review-item", "reviewing"),
      title: "Polish mobile navigation and declutter workflow chrome",
      description: "Improve phone readability and add direct links to review and release chats.",
      priority: "high",
      itemType: "feature",
      tags: ["mobile", "ui", "ux"],
      workerThreadId: "vibe-item:builder-review" as ThreadId,
      advisorThreadId: "vibe-advisor:advisor-review" as ThreadId,
      releaseThreadId: "vibe-release:release-review" as ThreadId,
      reviewRound: 2,
      branch: "vibe/polish-mobile-nav-1234",
    };
    const review: VibeReview = {
      reviewId: "rev-2" as VibeReview["reviewId"],
      itemId: reviewingItem.itemId,
      round: 2,
      reviewerThreadId: "vibe-review:round-2" as ThreadId,
      status: "running",
      targetGrade: "A",
      grades: [],
      summary: null,
      reviewedCommit: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      completedAt: null,
    };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [reviewingItem],
        reviews: [review],
      }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const chatStrip = container.querySelector<HTMLElement>(
        '[data-slot="vibe-card-workflow-chats"]',
      );
      expect(chatStrip).not.toBeNull();
      const primaryLink = chatStrip!.querySelector<HTMLAnchorElement>("a");
      expect(primaryLink?.textContent?.trim()).toContain("Review chat");
      const menuTrigger = chatStrip!.querySelector<HTMLButtonElement>(
        'button[aria-label="All workflow chats for Polish mobile navigation and declutter workflow chrome"]',
      )!;
      await act(async () => menuTrigger.click());
      const menuItems = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).map((el) => el.textContent?.trim());
      expect(menuItems.some((text) => text?.includes("Builder chat"))).toBe(true);
      expect(menuItems.some((text) => text?.includes("Advisor chat"))).toBe(true);
      expect(menuItems.some((text) => text?.includes("Review chat (R2)"))).toBe(true);
      expect(menuItems.some((text) => text?.includes("Merge chat"))).toBe(true);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("never renders a Review chat button on an In review card while reviewerThreadExists is false, then shows it once created", async () => {
    const reviewingItem: VibeItem = {
      ...makeItem("item-pending-review", "reviewing"),
      title: "Polish Acme settings header",
      workerThreadId: "vibe-item:item-pending-review" as ThreadId,
      reviewRound: 1,
    };
    const pendingReview: VibeReview = {
      reviewId: "rev-pending-1" as VibeReview["reviewId"],
      itemId: reviewingItem.itemId,
      round: 1,
      reviewerThreadId: "vibe-review:item-pending-review" as ThreadId,
      reviewerThreadExists: false,
      status: "running",
      targetGrade: "A+",
      grades: [],
      summary: null,
      reviewedCommit: null,
      createdAt: "2026-12-15T10:00:00.000Z",
      completedAt: null,
    };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [reviewingItem],
        reviews: [pendingReview],
      }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const chatStrip = container.querySelector<HTMLElement>(
        '[data-slot="vibe-card-workflow-chats"]',
      );
      expect(chatStrip).not.toBeNull();
      const linksBefore = Array.from(chatStrip!.querySelectorAll<HTMLAnchorElement>("a")).map(
        (el) => el.textContent?.trim() ?? "",
      );
      expect(linksBefore.some((text) => text.includes("Review chat"))).toBe(false);
      expect(linksBefore.some((text) => text.includes("Builder chat"))).toBe(true);
      expect(chatStrip!.querySelector('button[aria-label^="All workflow chats"]')).toBeNull();

      // Once the reviewer thread is created, Review chat R1 appears cleanly.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [reviewingItem],
          reviews: [{ ...pendingReview, reviewerThreadExists: true }],
        }),
      );
      await render();
      const primaryLinkAfter = chatStrip!.querySelector<HTMLAnchorElement>("a");
      expect(primaryLinkAfter?.textContent?.trim()).toContain("Review chat");
      expect(primaryLinkAfter?.textContent?.trim()).toContain("R1");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("keeps a Reviewer waiting-resource card in In review with its wait badge and clickable Review chat link", async () => {
    const waitingReviewItem: VibeItem = {
      ...makeItem("item-reviewer-wait", "waiting-resource"),
      title: "Verify rendering pass under load",
      workerThreadId: "vibe-item:item-reviewer-wait" as ThreadId,
      reviewRound: 2,
      resourceWait: {
        resource: VibeHostResourceName.make("GPU"),
        position: NonNegativeInt.make(1),
        state: "waiting",
        amount: NonNegativeInt.make(50),
        unit: "percent",
        role: "reviewer",
        requestedAt: "2026-12-28T10:00:00.000Z",
        grantedAt: null,
      },
    };
    const runningReview: VibeReview = {
      reviewId: "rev-wait-2" as VibeReview["reviewId"],
      itemId: waitingReviewItem.itemId,
      round: 2,
      reviewerThreadId: "vibe-review:item-reviewer-wait" as ThreadId,
      reviewerThreadExists: true,
      status: "running",
      targetGrade: "A+",
      grades: [],
      summary: null,
      reviewedCommit: null,
      createdAt: "2026-12-28T09:55:00.000Z",
      completedAt: null,
    };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [waitingReviewItem],
        reviews: [runningReview],
      }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      // In progress stays empty (0 active builders) while the Reviewer waiting-resource card stays in In review.
      const inProgressCount = container.querySelector<HTMLElement>(
        '[data-slot="vibe-in-progress-count"]',
      );
      expect(inProgressCount?.textContent).toContain("0");
      expect(container.textContent).toContain("No active builders");
      const inReviewTab = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes("In review"));
      expect(inReviewTab?.textContent).toContain("1");
      const waitBadge = container.querySelector<HTMLElement>(
        `[data-testid="vibe-item-resource-wait-${waitingReviewItem.itemId}"]`,
      );
      expect(waitBadge?.textContent).toContain("Waiting on GPU 50% (position 1)");
      expect(waitBadge?.getAttribute("title")).toContain("Waiting on GPU 50% (position 1)");
      const card = waitBadge?.closest<HTMLElement>("div.group");
      expect(card?.textContent).toContain("Verify rendering pass under load");
      const reviewLink = card?.querySelector<HTMLAnchorElement>(
        '[data-slot="vibe-card-workflow-chats"] a',
      );
      expect(reviewLink?.textContent?.trim()).toContain("Review chat");
      expect(reviewLink?.textContent?.trim()).toContain("R2");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("shows inline Steer on queued and active ticket cards without opening detail panel and hides it on done cards", async () => {
    const queuedItem: VibeItem = {
      ...makeItem("item-queued", "queued"),
      title: "Queued ticket",
      workerThreadId: null,
    };
    const workingItem: VibeItem = {
      ...makeItem("item-working", "working"),
      title: "Working ticket",
      workerThreadId: "vibe-item:item-working" as ThreadId,
    };
    const doneItem: VibeItem = {
      ...makeItem("item-done", "done"),
      title: "Done ticket",
      completedAt: "2026-12-14T11:00:00.000Z",
    };
    const stagedItem: VibeItem = {
      ...makeItem("item-staged", "ready-to-release"),
      title: "Staged release ticket",
      workerThreadId: "vibe-item:item-staged" as ThreadId,
    };
    const mergingItem: VibeItem = {
      ...makeItem("item-merging", "merging"),
      title: "Merging ticket",
      workerThreadId: "vibe-item:item-merging" as ThreadId,
    };

    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [queuedItem, workingItem, doneItem, stagedItem, mergingItem],
      }),
    );
    fixture.steerItem
      .mockResolvedValueOnce({
        _tag: "Success" as const,
        value: { delivery: "thread", threadId: workingItem.workerThreadId },
      })
      .mockResolvedValueOnce({
        _tag: "Success" as const,
        value: { delivery: "queued", threadId: null },
      });

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    await render();
    try {
      // Completed, ready-to-release, and merging items must not show a Steer button.
      for (const hiddenTitle of ["Done ticket", "Staged release ticket", "Merging ticket"]) {
        expect(
          container.querySelector<HTMLButtonElement>(`button[aria-label="Steer ${hiddenTitle}"]`),
        ).toBeNull();
      }

      // Steer an active working card inline without selecting/opening the detail panel.
      const workingSteerBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Steer Working ticket"]',
      )!;
      expect(workingSteerBtn).not.toBeNull();
      await act(async () => workingSteerBtn.click());

      expect(container.querySelector("[data-vibe-detail-panel]")).toBeNull();
      const workingInput = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Steering instruction for Working ticket"]',
      )!;
      expect(workingInput).not.toBeNull();

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          workingInput,
          "Add unit tests for Escape handling.",
        );
        workingInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        workingInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });

      expect(fixture.steerItem).toHaveBeenNthCalledWith(1, {
        environmentId: ENV_ID,
        input: { itemId: workingItem.itemId, message: "Add unit tests for Escape handling." },
      });
      expect(container.querySelector("[data-vibe-detail-panel]")).toBeNull();

      // Steer a queued card inline and verify queued confirmation.
      const queuedSteerBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Steer Queued ticket"]',
      )!;
      expect(queuedSteerBtn).not.toBeNull();
      await act(async () => queuedSteerBtn.click());

      const queuedInput = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Steering instruction for Queued ticket"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          queuedInput,
          "Keep mobile spacing tight.",
        );
        queuedInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        queuedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });

      expect(fixture.steerItem).toHaveBeenNthCalledWith(2, {
        environmentId: ENV_ID,
        input: { itemId: queuedItem.itemId, message: "Keep mobile spacing tight." },
      });
      const statuses = Array.from(container.querySelectorAll<HTMLElement>('[role="status"]')).map(
        (el) => el.textContent,
      );
      expect(statuses.some((text) => text?.includes("Steering note saved for start"))).toBe(true);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("blocks drag-to-Done, mobile Accept actions, and closes open Done-drop confirmation for merging and mergePriority items", async () => {
    fixture.noopCommand.mockClear();

    const priorityWorking: VibeItem = {
      ...makeItem("item-priority-working", "working"),
      title: "Priority working blocker",
      mergePriority: true,
    };
    const priorityReviewing: VibeItem = {
      ...makeItem("item-priority-reviewing", "reviewing"),
      title: "Priority reviewing blocker",
      mergePriority: true,
    };
    const priorityNeedsYou: VibeItem = {
      ...makeItem("item-priority-needs-you", "needs-you"),
      title: "Priority needs-you blocker",
      mergePriority: true,
      attention: {
        kind: "review-cap",
        message: "Reached limit.",
        at: "2026-12-10T11:30:00.000Z",
      },
    };
    const mergingItem: VibeItem = {
      ...makeItem("item-merging", "merging"),
      title: "Currently merging ticket",
      mergePriority: false,
    };
    const eligibleNeedsYou: VibeItem = {
      ...makeItem("item-eligible-needs-you", "needs-you"),
      title: "Eligible needs-you ticket",
      mergePriority: false,
      reviewRound: 2,
      attention: {
        kind: "review-cap",
        message: "Reached limit.",
        at: "2026-12-10T11:30:00.000Z",
      },
    };
    const reviewForEligible: VibeReview = {
      reviewId: "review-eligible-2" as VibeReview["reviewId"],
      itemId: eligibleNeedsYou.itemId,
      round: 2,
      reviewerThreadId: "vibe-review:eligible:2" as ThreadId,
      status: "failed",
      targetGrade: "A",
      grades: [{ discipline: "Code", grade: "B+", findings: "Close." }],
      summary: "Minor polish left.",
      reviewedCommit: "1234567890abcdef1234567890abcdef12345678",
      createdAt: "2026-12-10T11:20:00.000Z",
      completedAt: "2026-12-10T11:25:00.000Z",
    };

    fixture.boardResult = AsyncResult.success({
      ...makeSnapshot({
        items: [
          priorityWorking,
          priorityReviewing,
          priorityNeedsYou,
          mergingItem,
          eligibleNeedsYou,
        ],
        reviews: [reviewForEligible],
      }),
      usesWorktrees: true,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();

      // Active mergePriority items can only drag to Queue (not Done).
      const workingHandle = container.querySelector(
        'button[aria-label="Drag Priority working blocker to Queue"]',
      );
      expect(workingHandle).not.toBeNull();
      expect(
        container.querySelector(
          'button[aria-label="Drag Priority working blocker to Queue or Staged"]',
        ),
      ).toBeNull();

      const reviewingHandle = container.querySelector(
        'button[aria-label="Drag Priority reviewing blocker to Queue"]',
      );
      expect(reviewingHandle).not.toBeNull();
      expect(
        container.querySelector(
          'button[aria-label="Drag Priority reviewing blocker to Queue or Staged"]',
        ),
      ).toBeNull();

      // Needs-you mergePriority item has no drag-to-Staged handle and no mobile Accept action menu.
      expect(
        container.querySelector('button[aria-label="Drag Priority needs-you blocker to Staged"]'),
      ).toBeNull();
      expect(
        container.querySelector('button[aria-label="Reorder or move Priority needs-you blocker"]'),
      ).toBeNull();

      // Merging item has no drag handle or move/accept menu.
      expect(
        container.querySelector('button[aria-label="Drag Currently merging ticket to Staged"]'),
      ).toBeNull();
      expect(
        container.querySelector('button[aria-label="Reorder or move Currently merging ticket"]'),
      ).toBeNull();

      // Mobile actions menu on priorityWorking omits "Accept as Staged…".
      const priorityWorkingMenuBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Reorder or move Priority working blocker"]',
      );
      expect(priorityWorkingMenuBtn).not.toBeNull();
      await act(async () => priorityWorkingMenuBtn!.click());
      const menuLabels = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).map((el) => el.textContent ?? "");
      expect(menuLabels.some((label) => label.includes("Stop & return to queue"))).toBe(true);
      expect(menuLabels.some((label) => label.includes("Accept as Staged"))).toBe(false);
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });

      // Open the Accept confirmation dialog for the eligible item, then transition it into
      // mergePriority=true (and later status="merging") -> confirmation closes automatically.
      for (const transition of [
        { mergePriority: true },
        { status: "merging" as const, mergePriority: false },
      ]) {
        fixture.boardResult = AsyncResult.success({
          ...makeSnapshot({
            items: [eligibleNeedsYou],
            reviews: [reviewForEligible],
          }),
          usesWorktrees: true,
        });
        await render();

        const eligibleMenuBtn = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Reorder or move Eligible needs-you ticket"]',
        );
        expect(eligibleMenuBtn).not.toBeNull();
        await act(async () => eligibleMenuBtn!.click());
        const acceptMenuItem = Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent?.includes("Accept as Staged"));
        expect(acceptMenuItem).toBeDefined();
        await act(async () => acceptMenuItem!.click());

        expect(
          Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).some((el) =>
            el.textContent?.includes("Accept Round 2"),
          ),
        ).toBe(true);

        fixture.boardResult = AsyncResult.success({
          ...makeSnapshot({
            items: [{ ...eligibleNeedsYou, ...transition }],
            reviews: [reviewForEligible],
          }),
          usesWorktrees: true,
        });
        await render();

        expect(
          Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).some((el) =>
            el.textContent?.includes("Accept Round 2"),
          ),
        ).toBe(false);
      }

      expect(fixture.noopCommand).not.toHaveBeenCalled();
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("shows a compact Deploy button under the Done lane in manual deploy mode and deploys the newest release", async () => {
    const makeRelease = (
      overrides: Omit<Partial<VibeReleaseHistoryEntry>, "releaseId"> & {
        readonly releaseId: string;
      },
    ): VibeReleaseHistoryEntry => {
      const { releaseId, ...rest } = overrides;
      return {
        releaseId: releaseId as VibeReleaseId,
        projectId: PROJECT_ID,
        baseBranch: "main",
        releaseVersion: "v0.1.1200",
        status: "shipped",
        autoApproved: true,
        itemIds: ["item-1" as VibeItemId],
        itemTitles: ["Shipped work"],
        landedCommits: ["abc1234567890"],
        createdAt: "2026-12-14T10:00:00.000Z",
        shippedAt: "2026-12-14T10:05:00.000Z",
        deployStatus: null,
        deployThreadId: null,
        deploySummary: null,
        deployError: null,
        deployStartedAt: null,
        deployCompletedAt: null,
        deployFailureAcknowledgedAt: null,
        deployConfigured: true,
        ...rest,
      };
    };

    const olderPending = makeRelease({
      releaseId: "rel-older",
      releaseVersion: "v0.1.1199",
      createdAt: "2026-12-14T09:00:00.000Z",
      shippedAt: "2026-12-14T09:05:00.000Z",
    });
    const newestPending = makeRelease({
      releaseId: "rel-newest",
      releaseVersion: "v0.1.1200",
      createdAt: "2026-12-14T10:00:00.000Z",
      shippedAt: "2026-12-14T10:05:00.000Z",
    });
    const deployedEarlier = makeRelease({
      releaseId: "rel-deployed",
      releaseVersion: "v0.1.1198",
      createdAt: "2026-12-14T08:00:00.000Z",
      shippedAt: "2026-12-14T08:05:00.000Z",
      deployStatus: "succeeded",
    });

    let resolveDeploy!: (value: { _tag: "Success" }) => void;
    fixture.deployRelease.mockImplementationOnce(
      () =>
        new Promise<{ _tag: "Success" }>((resolve) => {
          resolveDeploy = resolve;
        }),
    );

    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        deployMode: "manual",
        deployWorkflowFiles: ["scripts/deploy.sh"],
        recentReleases: [newestPending, olderPending, deployedEarlier],
      }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    await render();
    try {
      const banner = container.querySelector<HTMLElement>(
        '[data-slot="vibe-manual-deploy-banner"]',
      );
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("Ready to deploy");
      expect(banner?.textContent).toContain("v0.1.1200");
      expect(banner?.textContent).toContain("(+1 earlier)");

      const deployBtn = banner?.querySelector<HTMLButtonElement>("button");
      expect(deployBtn).not.toBeNull();
      expect(deployBtn?.textContent).toContain("Deploy");
      expect(deployBtn?.getAttribute("aria-label")).toBe("Deploy v0.1.1200");
      // Compact control rule: never inflate visible button surfaces to 44px.
      expect(deployBtn?.className).not.toMatch(/\b(?:min-h-11|h-11|min-w-11|size-11)\b/);

      // Clicking triggers deployRelease for the newest deployable release and shows in-flight state.
      await act(async () => {
        deployBtn!.click();
      });
      expect(fixture.deployRelease).toHaveBeenCalledTimes(1);
      expect(fixture.deployRelease).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { releaseId: "rel-newest" },
      });
      expect(deployBtn?.disabled).toBe(true);
      expect(deployBtn?.getAttribute("aria-busy")).toBe("true");
      expect(deployBtn?.textContent).toContain("Queueing…");

      // Second click while in flight is ignored.
      await act(async () => {
        deployBtn!.click();
      });
      expect(fixture.deployRelease).toHaveBeenCalledTimes(1);

      // Resolve deploy before snapshot arrives: stays optimistically queued and disabled to prevent spam.
      await act(async () => {
        resolveDeploy({ _tag: "Success" });
      });
      expect(deployBtn?.disabled).toBe(true);
      expect(deployBtn?.getAttribute("aria-busy")).toBe("true");
      expect(deployBtn?.textContent).toContain("Queued…");
      await act(async () => {
        deployBtn!.click();
      });
      expect(fixture.deployRelease).toHaveBeenCalledTimes(1);

      // Snapshot transition to queued keeps the banner visible in disabled Queued… state.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 1,
          recentReleases: [
            { ...newestPending, deployStatus: "queued" },
            { ...olderPending, blockedByNewerDeploy: true },
            deployedEarlier,
          ],
        }),
      );
      await render();

      const queuedBanner = container.querySelector<HTMLElement>(
        '[data-slot="vibe-manual-deploy-banner"]',
      );
      expect(queuedBanner).not.toBeNull();
      expect(queuedBanner?.getAttribute("data-deploy-status")).toBe("queued");
      expect(queuedBanner?.textContent).toContain("Deploy queued");
      expect(queuedBanner?.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);
      expect(queuedBanner?.querySelector<HTMLButtonElement>("button")?.textContent).toContain(
        "Queued…",
      );
      expect(container.textContent).toContain("1 active deployment");
      expect(container.textContent).toContain("Open deployments");

      // Snapshot transition to running consolidates both banners into one compact status
      // with a single spinner, no redundant disabled Deploying… action, and distinct
      // Deploy chat + Deployments buttons.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 1,
          recentReleases: [
            {
              ...newestPending,
              deployStatus: "running",
              deployThreadId: "thread-deploy-live" as ThreadId,
            },
            { ...olderPending, blockedByNewerDeploy: true },
            deployedEarlier,
          ],
        }),
      );
      await render();

      expect(container.querySelector('[data-slot="vibe-active-deployments-banner"]')).toBeNull();
      const runningBanner = container.querySelector<HTMLElement>(
        '[data-slot="vibe-manual-deploy-banner"]',
      );
      expect(runningBanner?.getAttribute("data-deploy-status")).toBe("running");
      expect(runningBanner?.textContent).toContain("Deploying");
      expect(runningBanner?.textContent).toContain("v0.1.1200");
      expect(runningBanner?.textContent).toContain("(+1 earlier)");
      expect(runningBanner?.querySelectorAll(".animate-spin").length).toBe(1);
      const runningButtons = [
        ...(runningBanner?.querySelectorAll<HTMLButtonElement>("button") ?? []),
      ];
      expect(runningButtons.some((btn) => btn.textContent?.includes("Deploying…"))).toBe(false);
      expect(runningButtons.some((btn) => btn.disabled)).toBe(false);
      expect(runningButtons.some((btn) => btn.textContent?.trim() === "Deploy chat")).toBe(true);
      expect(runningButtons.some((btn) => btn.textContent?.trim() === "Deployments")).toBe(true);

      // Once deploy succeeds, the manual deploy banner hides cleanly.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 0,
          recentReleases: [
            { ...newestPending, deployStatus: "succeeded" },
            { ...olderPending, supersededByDeploy: true },
            deployedEarlier,
          ],
        }),
      );
      await render();
      expect(container.querySelector('[data-slot="vibe-manual-deploy-banner"]')).toBeNull();
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("shows approval copy when deployApprovalRequired is set and handles deploy errors gracefully", async () => {
    const heldRelease: VibeReleaseHistoryEntry = {
      releaseId: "rel-approval" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v0.1.1201",
      status: "shipped",
      autoApproved: true,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Held release"],
      landedCommits: ["def9876543210"],
      createdAt: "2026-12-14T11:00:00.000Z",
      shippedAt: "2026-12-14T11:05:00.000Z",
      deployStatus: null,
      deployApprovalRequired: true,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
      deployConfigured: true,
    };

    fixture.deployRelease.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Deploy runner offline")),
    });
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        deployMode: "manual",
        deployPrompt: "Deploy to production",
        recentReleases: [heldRelease],
      }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    await render();
    try {
      const banner = container.querySelector<HTMLElement>(
        '[data-slot="vibe-manual-deploy-banner"]',
      );
      expect(banner?.textContent).toContain("Deploy approval");
      expect(banner?.textContent).toContain("v0.1.1201");
      const deployBtn = banner?.querySelector<HTMLButtonElement>("button");
      expect(deployBtn?.textContent).toContain("Approve deploy");
      expect(deployBtn?.getAttribute("aria-label")).toBe("Approve deploy v0.1.1201");

      await act(async () => {
        deployBtn!.click();
      });
      expect(fixture.deployRelease).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { releaseId: "rel-approval" },
      });
      // Re-enabled after failure so the user can retry.
      expect(deployBtn?.disabled).toBe(false);
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("hides the Done lane manual Deploy button in auto mode, when unconfigured, when already deployed, or when no newer undeployed release exists", async () => {
    const baseRelease = (
      overrides: Partial<VibeReleaseHistoryEntry> = {},
    ): VibeReleaseHistoryEntry => ({
      releaseId: "rel-1" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v0.1.1202",
      status: "shipped",
      autoApproved: true,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Feature"],
      landedCommits: ["1122334455667"],
      createdAt: "2026-12-14T10:00:00.000Z",
      shippedAt: "2026-12-14T10:05:00.000Z",
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
      deployConfigured: true,
      ...overrides,
    });

    const hiddenCases: ReadonlyArray<{
      readonly label: string;
      readonly snapshot: VibeBoardSnapshot;
    }> = [
      {
        label: "auto deploy mode",
        snapshot: makeSnapshot({
          deployMode: "auto",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [baseRelease()],
        }),
      },
      {
        label: "deploy unconfigured",
        snapshot: makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: [],
          deployPrompt: null,
          recentReleases: [baseRelease({ deployConfigured: false })],
        }),
      },
      {
        label: "latest release already succeeded",
        snapshot: makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [
            baseRelease({ releaseId: "rel-2" as VibeReleaseId, deployStatus: "succeeded" }),
            baseRelease({
              releaseId: "rel-1" as VibeReleaseId,
              createdAt: "2026-12-14T09:00:00.000Z",
              shippedAt: "2026-12-14T09:05:00.000Z",
              deployStatus: null,
            }),
          ],
        }),
      },
      {
        label: "latest release superseded by deploy",
        snapshot: makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [baseRelease({ supersededByDeploy: true })],
        }),
      },
      {
        label: "no releases yet",
        snapshot: makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [],
        }),
      },
      {
        label: "only shipping release (not yet shipped)",
        snapshot: makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [baseRelease({ status: "shipping", shippedAt: null })],
        }),
      },
      {
        label: "shipped release without commits or version",
        snapshot: makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [baseRelease({ releaseVersion: null, landedCommits: [] })],
        }),
      },
    ];

    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      for (const testCase of hiddenCases) {
        fixture.boardResult = AsyncResult.success(testCase.snapshot);
        await render();
        expect(
          container.querySelector('[data-slot="vibe-manual-deploy-banner"]'),
          `expected banner to be hidden for: ${testCase.label}`,
        ).toBeNull();
      }

      // When an older release is active AND a strictly newer undeployed release lands, show both banners.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 1,
          recentReleases: [
            baseRelease({
              releaseId: "rel-newer" as VibeReleaseId,
              releaseVersion: "v0.1.1203",
              createdAt: "2026-12-14T11:00:00.000Z",
              shippedAt: "2026-12-14T11:05:00.000Z",
              deployStatus: null,
            }),
            baseRelease({
              releaseId: "rel-active" as VibeReleaseId,
              releaseVersion: "v0.1.1202",
              createdAt: "2026-12-14T10:00:00.000Z",
              shippedAt: "2026-12-14T10:05:00.000Z",
              deployStatus: "running",
            }),
          ],
        }),
      );
      await render();
      expect(container.textContent).toContain("1 active deployment");
      const banner = container.querySelector<HTMLElement>(
        '[data-slot="vibe-manual-deploy-banner"]',
      );
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("v0.1.1203");
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry renders the Done lane manual Deploy banner compactly without overflow across desktop/mobile and light/dark themes",
    async () => {
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const pendingRelease: VibeReleaseHistoryEntry = {
        releaseId: "rel-browser-1" as VibeReleaseId,
        projectId: PROJECT_ID,
        baseBranch: "main",
        releaseVersion: "v0.1.1250",
        status: "shipped",
        autoApproved: true,
        itemIds: ["item-1" as VibeItemId],
        itemTitles: ["Shipped feature"],
        landedCommits: ["abcdef1234567"],
        createdAt: "2026-12-14T11:00:00.000Z",
        shippedAt: "2026-12-14T11:05:00.000Z",
        deployStatus: null,
        deployThreadId: null,
        deploySummary: null,
        deployError: null,
        deployStartedAt: null,
        deployCompletedAt: null,
        deployFailureAcknowledgedAt: null,
        deployConfigured: true,
      };
      const olderPending: VibeReleaseHistoryEntry = {
        ...pendingRelease,
        releaseId: "rel-browser-0" as VibeReleaseId,
        releaseVersion: "v0.1.1249",
        createdAt: "2026-12-14T10:00:00.000Z",
        shippedAt: "2026-12-14T10:05:00.000Z",
      };

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          recentReleases: [pendingRelease, olderPending],
        }),
      );

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const hadDarkClass = document.documentElement.classList.contains("dark");
      try {
        for (const theme of ["light", "dark"] as const) {
          document.documentElement.classList.toggle("dark", theme === "dark");

          // Desktop width
          await act(async () => page.viewport(1280, 800));
          await render();
          const desktopBanner = container.querySelector<HTMLElement>(
            '[data-slot="vibe-manual-deploy-banner"]',
          )!;
          expect(desktopBanner).not.toBeNull();
          const desktopBannerRect = desktopBanner.getBoundingClientRect();
          const desktopParentRect = desktopBanner.parentElement!.getBoundingClientRect();
          expect(desktopBannerRect.width).toBeGreaterThan(100);
          expect(desktopBannerRect.height).toBeGreaterThan(24);
          expect(desktopBannerRect.right).toBeLessThanOrEqual(desktopParentRect.right + 1);
          expect(desktopBanner.scrollWidth).toBeLessThanOrEqual(desktopBanner.clientWidth + 1);

          const desktopBtn = desktopBanner.querySelector<HTMLButtonElement>("button")!;
          const desktopBtnRect = desktopBtn.getBoundingClientRect();
          expect(desktopBtnRect.height).toBeGreaterThanOrEqual(22);
          expect(desktopBtnRect.height).toBeLessThanOrEqual(32);
          expect(desktopBtnRect.right).toBeLessThanOrEqual(desktopBannerRect.right + 1);

          // Narrow mobile width
          await act(async () => page.viewport(375, 760));
          await render();
          await act(async () => page.getByRole("tab", { name: /^Staged/ }).click());
          const mobileBanner = container.querySelector<HTMLElement>(
            '[data-slot="vibe-manual-deploy-banner"]',
          )!;
          expect(mobileBanner).not.toBeNull();
          const mobileBannerRect = mobileBanner.getBoundingClientRect();
          const mobileParentRect = mobileBanner.parentElement!.getBoundingClientRect();
          expect(mobileBannerRect.width).toBeGreaterThan(200);
          expect(mobileBannerRect.right).toBeLessThanOrEqual(mobileParentRect.right + 1);
          expect(mobileBanner.scrollWidth).toBeLessThanOrEqual(mobileBanner.clientWidth + 1);

          const mobileBtn = mobileBanner.querySelector<HTMLButtonElement>("button")!;
          const mobileBtnRect = mobileBtn.getBoundingClientRect();
          expect(mobileBtnRect.height).toBeGreaterThanOrEqual(24);
          expect(mobileBtnRect.height).toBeLessThanOrEqual(32);
          expect(mobileBtnRect.right).toBeLessThanOrEqual(mobileBannerRect.right + 1);
        }

        // Keyboard activation on the Deploy button invokes deployRelease.
        const deployBtn = container.querySelector<HTMLButtonElement>(
          '[data-slot="vibe-manual-deploy-banner"] button',
        )!;
        deployBtn.focus();
        await act(async () => userEvent.keyboard("{Enter}"));
        expect(fixture.deployRelease).toHaveBeenCalledTimes(1);
        expect(fixture.deployRelease).toHaveBeenCalledWith({
          environmentId: ENV_ID,
          input: { releaseId: "rel-browser-1" },
        });
      } finally {
        document.documentElement.classList.toggle("dark", hadDarkClass);
        await unmount();
        container.remove();
      }
    },
  );

  it("shows waiting-merge badge referencing the target item and lets the owner clear/resume the wait from the card", async () => {
    fixture.clearMergeWait.mockClear();
    const waitingItem: VibeItem = {
      ...makeItem("item-wait-1", "waiting-merge"),
      title: "Build dashboard card",
      mergeWait: {
        targetItemId: "item-dep-2" as VibeItemId,
        targetItemTitle: "Add shared API schema",
        reason: "Needs API schema merged first",
        state: "waiting",
        resolution: null,
        requestedAt: "2026-12-10T10:00:00.000Z",
        readyAt: null,
      },
    };
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        items: [waitingItem],
      }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const badge = container.querySelector<HTMLElement>(
        '[data-testid="vibe-item-merge-wait-item-wait-1"]',
      );
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toContain("Waiting on Add shared API schema to merge");

      const resumeBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-item-clear-merge-wait-item-wait-1"]',
      );
      expect(resumeBtn).not.toBeNull();
      expect(resumeBtn?.textContent).toBe("Resume without it");
      await act(async () => resumeBtn!.click());

      expect(fixture.clearMergeWait).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { itemId: "item-wait-1" },
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  describe("a wait for something no person has to do", () => {
    const wait: VibeItemWait = {
      target: { kind: "chat", threadId: "scans" as ThreadId, title: "Test results" },
      sentence: "ten scans are still running",
      setBy: { kind: "builder" },
      setAt: "2026-12-10T10:00:00.000Z",
      latestAt: "2026-12-11T10:00:00.000Z",
      criteria: [{ id: "C7", text: "All ten scans pass." }],
      state: "waiting",
    };
    const active: VibeItem = {
      ...makeItem("waiter", "waiting-merge"),
      title: "Build dashboard card",
      wait,
    };
    const queued: VibeItem = {
      ...makeItem("queued-waiter", "queued"),
      title: "Send the weekly summary",
      wait: {
        target: { kind: "time", at: "2099-12-28T14:00:00.000Z" },
        sentence: "the nightly export is done by then",
        setBy: { kind: "chat", threadId: "steer" as ThreadId, title: "Release planning" },
        setAt: "2026-12-10T10:00:00.000Z",
        criteria: [],
        state: "waiting",
      },
    };
    const open = async (items: ReadonlyArray<VibeItem>) => {
      fixture.clearMergeWait.mockClear();
      fixture.boardResult = AsyncResult.success(makeSnapshot({ autoDequeue: false, items }));
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const board = renderBoard(container);
      await board.render();
      return {
        container,
        render: board.render,
        find: (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`),
        close: async () => {
          await board.unmount();
          container.remove();
        },
      };
    };

    it("shows who it waits for, why, since when and who set it, outside Needs you", async () => {
      const board = await open([active]);
      try {
        expect(board.find("vibe-item-merge-wait-waiter")?.textContent).toBe("Waiting");
        const line = board.find("vibe-item-wait-waiter")!.textContent!;
        expect(line).toContain("Waiting for Test results chat: ten scans are still running");
        expect(line).toMatch(/Since .*Dec.* · set by the Builder/u);
        expect(board.container.textContent).not.toContain("Needs you");
        const end = board.find("vibe-item-clear-merge-wait-waiter")!;
        expect(end.textContent).toBe("End the wait");
        await act(async () => end.click());
        expect(fixture.clearMergeWait).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "waiter" },
        });
      } finally {
        await board.close();
      }
    });

    it("shows the wait of a queued ticket and offers to end it instead of Start", async () => {
      const board = await open([queued, makeItem("next", "queued")]);
      try {
        const card = document.getElementById("vibe-item-card-queued-waiter")!.parentElement!;
        const line = board.find("vibe-item-wait-queued-waiter")!.textContent!;
        expect(line).toMatch(/Waiting until .*2099.*: the nightly export is done by then/u);
        expect(line).toContain('set by the chat "Release planning"');
        const labels = [...card.parentElement!.querySelectorAll("button")].map(
          (entry) => entry.textContent,
        );
        expect(labels).toContain("End the wait");
        expect(labels.some((label) => label?.startsWith("Start"))).toBe(false);
        await act(async () => board.find("vibe-item-clear-merge-wait-queued-waiter")!.click());
        expect(fixture.clearMergeWait).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "queued-waiter" },
        });
      } finally {
        await board.close();
      }
    });

    defineTest.runIf(inBrowser)(
      "stays inside its card from desktop to 320px",
      async () => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        const board = await open([active, queued]);
        try {
          for (const width of [1280, 430, 390, 320]) {
            await act(async () => page.viewport(width, 760));
            await board.render();
            for (const [lane, id] of [
              ["In progress", "waiter"],
              ["Queue", "queued-waiter"],
            ] as const) {
              if (width < 768) {
                const tab = [...board.container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
                  (entry) => entry.textContent?.startsWith(lane),
                )!;
                await act(async () => tab.click());
              }
              const card = document
                .getElementById(`vibe-item-card-${id}`)!
                .parentElement!.getBoundingClientRect();
              for (const part of ["merge-wait", "wait", "clear-merge-wait"]) {
                const element = board.find(`vibe-item-${part}-${id}`)!;
                const box = element.getBoundingClientRect();
                expect(box.width).toBeGreaterThan(0);
                expect(box.left).toBeGreaterThanOrEqual(card.left);
                expect(box.right).toBeLessThanOrEqual(card.right);
                expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
              }
              // The badge keeps its descenders.
              const label = board.find(`vibe-item-merge-wait-${id}`)!.querySelector("span")!;
              expect(label.scrollHeight).toBeLessThanOrEqual(label.clientHeight);
            }
          }
        } finally {
          await board.close();
        }
      },
      20_000,
    );
  });

  describe("a wait that needs someone", () => {
    const waiting: VibeItem = {
      ...makeItem("waiter", "waiting-merge"),
      title: "Build dashboard card",
      mergeWait: {
        targetItemId: "target" as VibeItemId,
        targetItemTitle: "Add shared schema",
        reason: "Needs the new fields",
        state: "waiting",
        resolution: null,
        requestedAt: "2026-12-10T10:00:00.000Z",
        readyAt: null,
      },
    };
    const target: VibeItem = { ...makeItem("target", "queued"), title: "Add shared schema" };
    const open = async (snapshot: Parameters<typeof makeSnapshot>[0]) => {
      fixture.boardResult = AsyncResult.success(makeSnapshot(snapshot));
      fixture.startItem.mockClear();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const board = renderBoard(container);
      await board.render();
      const find = <T extends HTMLElement = HTMLElement>(testId: string) =>
        container.querySelector<T>(`[data-testid="${testId}"]`);
      return {
        container,
        badge: (id = "waiter") => find(`vibe-item-stuck-wait-${id}`),
        unblock: (id = "waiter") => find<HTMLButtonElement>(`vibe-item-unblock-${id}`),
        find,
        close: async () => {
          await board.unmount();
          container.remove();
        },
      };
    };

    it("names the queued ticket on Manual and starts it from the waiting card", async () => {
      const board = await open({ autoDequeue: false, items: [waiting, target] });
      try {
        expect(board.badge()?.textContent).toBe("Waiting on Add shared schema · Needs Start");
        expect(board.badge()?.title).toBe(
          "Waiting on Add shared schema, which is queued and needs Start. Needs the new fields",
        );
        const start = board.unblock()!;
        expect(start.textContent).toBe("Start Add shared schema");
        expect(start.getAttribute("aria-label")).toBe(
          "Start Add shared schema, which Build dashboard card is waiting on",
        );
        const resume = board.find("vibe-item-clear-merge-wait-waiter");
        expect(resume?.textContent).toBe("Resume without it");
        expect(resume?.getAttribute("aria-label")).toBe(
          "Resume without it: Build dashboard card goes on without Add shared schema",
        );
        expect(resume?.title).toContain('without the work from "Add shared schema"');
        await act(async () => start.click());
        expect(fixture.startItem).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "target" },
        });
      } finally {
        await board.close();
      }
    });

    it("keeps the ordinary wording on Auto-dequeue", async () => {
      const board = await open({ autoDequeue: true, items: [waiting, target] });
      try {
        expect(board.badge()).toBeNull();
        expect(board.unblock()).toBeNull();
        expect(board.find("vibe-item-merge-wait-waiter")?.textContent).toBe(
          "Waiting on Add shared schema to merge",
        );
      } finally {
        await board.close();
      }
    });

    it("opens the ticket instead when the slots are full", async () => {
      const board = await open({
        autoDequeue: false,
        items: [waiting, target, makeItem("active", "working")],
      });
      try {
        const button = board.unblock()!;
        expect(button.textContent).toBe("Open Add shared schema");
        await act(async () => button.click());
        expect(fixture.startItem).not.toHaveBeenCalled();
        expect(board.container.querySelector('[aria-label="Item details"]')?.textContent).toBe(
          "Add shared schema",
        );
      } finally {
        await board.close();
      }
    });

    it("does not flag a runnable queued blocker as Needs Start on Manual, and names a stopped blocker", async () => {
      const queuedBoard = await open({
        autoDequeue: false,
        usesWorktrees: true,
        items: [
          waiting,
          { ...target, status: "merging", workspaceKind: "worktree" },
          { ...makeItem("blocker", "queued"), title: "Fix login redirect", mergePriority: true },
        ],
      });
      try {
        expect(queuedBoard.badge()).toBeNull();
        expect(queuedBoard.badge("target")).toBeNull();
      } finally {
        await queuedBoard.close();
      }

      const ownerStoppedBoard = await open({
        autoDequeue: false,
        usesWorktrees: true,
        items: [
          waiting,
          { ...target, status: "merging", workspaceKind: "worktree" },
          {
            ...makeItem("blocker", "queued"),
            title: "Fix login redirect",
            mergePriority: true,
            mergeResolution: {
              source: "release-kickback",
              targetBranch: "main",
              conflictFiles: [],
              reviewedCommit: null,
              detail: null,
              since: "2026-12-10T10:00:00.000Z",
              holdStoppedAt: "2026-12-10T10:05:00.000Z",
            },
          },
        ],
      });
      try {
        expect(ownerStoppedBoard.badge()?.textContent).toBe(
          "Held up by Fix login redirect · Needs Start",
        );
        expect(ownerStoppedBoard.badge("target")?.textContent).toBe(
          "Waiting to merge behind Fix login redirect · Needs Start",
        );
        await act(async () => ownerStoppedBoard.unblock("target")!.click());
        expect(fixture.startItem).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "blocker" },
        });
      } finally {
        await ownerStoppedBoard.close();
      }
      fixture.startItem.mockClear();

      const stoppedBoard = await open({
        autoDequeue: false,
        usesWorktrees: true,
        items: [
          waiting,
          { ...target, status: "merging", workspaceKind: "worktree" },
          {
            ...makeItem("blocker", "needs-you"),
            title: "Fix login redirect",
            mergePriority: true,
            attention: {
              kind: "turn-failed",
              message: "Builder stopped.",
              at: "2026-12-10T10:00:00.000Z",
            },
          },
        ],
      });
      try {
        expect(stoppedBoard.badge()?.textContent).toBe("Held up by Fix login redirect · Needs you");
        expect(stoppedBoard.badge("target")?.textContent).toBe(
          "Waiting to merge behind Fix login redirect · Needs you",
        );
        await act(async () => stoppedBoard.unblock("target")!.click());
        expect(fixture.startItem).not.toHaveBeenCalled();
        expect(
          stoppedBoard.container.querySelector('[aria-label="Item details"]')?.textContent,
        ).toBe("Fix login redirect");
      } finally {
        await stoppedBoard.close();
      }
    });
  });

  describe("a merge held on purpose", () => {
    const REPOSITORY_ROOT = "/Users/me/acme";
    const setBy = { kind: "owner" } as const;
    const setAt = "2026-12-10T10:00:00.000Z";
    const held: VibeItem = {
      ...makeItem("held", "ready-to-release"),
      title: "Build dashboard card",
      workspaceKind: "worktree",
      repositoryRoot: REPOSITORY_ROOT,
      mergeAfter: {
        condition: {
          kind: "items",
          targets: [
            { itemId: "schema" as VibeItemId, title: "Add shared schema", state: "waiting" },
          ],
        },
        reason: "needs the new field",
        mergeWhenMet: false,
        setBy,
        setAt,
      },
    };
    const schema: VibeItem = {
      ...makeItem("schema", "working"),
      title: "Add shared schema",
      workspaceKind: "worktree",
    };
    const landed: VibeItem = { ...makeItem("landed", "done"), title: "Landed work" };
    const open = async (
      snapshot: Parameters<typeof makeSnapshot>[0],
      supported = true,
      containedSupported = supported,
      canMergeAnyway = supported,
    ) => {
      fixture.configs = new Map([
        [
          ENV_ID,
          {
            providers: [],
            environment: { label: "Studio Mac" },
            vibeMergeAfter: supported,
            vibeContainedIn: containedSupported,
            vibeMergeGroups: supported,
            vibeMergeAnyway: canMergeAnyway,
          },
        ],
      ]);
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ usesWorktrees: true, repositoryRoot: REPOSITORY_ROOT, ...snapshot }),
      );
      fixture.setMergeAfter.mockClear();
      fixture.liftMergeAfter.mockClear();
      fixture.setContainedIn.mockClear();
      fixture.setMergeGroup.mockClear();
      fixture.clearMergeGroup.mockClear();
      fixture.mergeAnyway.mockClear();
      fixture.shipRelease.mockClear();
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.appendChild(container);
      const board = renderBoard(container);
      await board.render();
      const find = <T extends HTMLElement = HTMLElement>(testId: string) =>
        document.querySelector<T>(`[data-testid="${testId}"]`);
      return {
        container,
        render: board.render,
        find,
        /** The whole card, down to its footer. */
        card: (id: string) => {
          let card = find(`vibe-item-merge-hold-${id}`)!.parentElement!;
          while (!card.querySelector('[aria-haspopup="menu"]')) card = card.parentElement!;
          return card;
        },
        /** Picks an entry of a card's menu. */
        pick: async (id: string, label: string) => {
          await act(async () => find(`vibe-item-more-${id}`)!.click());
          const entries = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
          const entry = entries.find((candidate) => candidate.textContent === label);
          if (!entry) {
            throw new Error(`No "${label}" in ${entries.map((item) => item.textContent)}`);
          }
          await act(async () => entry.click());
        },
        close: async () => {
          await board.unmount();
          container.remove();
        },
      };
    };
    const dialog = () =>
      document.querySelector<HTMLElement>(
        '[data-testid="vibe-merge-after-dialog"], [data-testid="vibe-contained-in-dialog"], [data-testid="vibe-merge-group-dialog"]',
      )!;
    const labelled = <T extends HTMLElement>(text: string, selector: string) => {
      const label = [...dialog().querySelectorAll("label")].find((entry) =>
        entry.textContent?.includes(text),
      );
      const control = label?.htmlFor
        ? document.getElementById(label.htmlFor)
        : label?.querySelector(selector);
      if (!control) throw new Error(`No control labelled "${text}"`);
      return control as T;
    };
    const press = (label: string) =>
      act(async () =>
        [...dialog().querySelectorAll("button")]
          .find((button) => button.textContent === label)!
          .click(),
      );
    const type = (input: HTMLInputElement, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });

    it("stays in Staged with one quiet line and is not offered to ship", async () => {
      const board = await open({ releaseApproval: "manual", items: [held, schema] });
      try {
        const card = board.card("held");
        expect(board.find("vibe-item-merge-hold-held")?.textContent).toBe(
          "Merges after Add shared schema: needs the new field",
        );
        expect(card.textContent).not.toContain("Ready to merge");
        expect(board.find("vibe-item-stuck-wait-held")).toBeNull();
        expect(board.find("vibe-board-release-banner")).toBeNull();
        expect(board.container.textContent).not.toMatch(/\d+ ready to merge/u);
      } finally {
        await board.close();
      }
    });

    it("says in the stuck wording when the other ticket will not move by itself", async () => {
      const board = await open({
        autoDequeue: false,
        items: [held, { ...schema, status: "queued" }],
      });
      try {
        expect(board.find("vibe-item-stuck-wait-held")?.textContent).toContain("Needs Start");
        expect(board.find("vibe-item-merge-hold-held")).toBeNull();
      } finally {
        await board.close();
      }
    });

    it("ships the rest and says which ticket it left out, and why", async () => {
      const toasts = vi.spyOn(toastManager, "add");
      const ready: VibeItem = {
        ...makeItem("ready", "ready-to-release"),
        title: "Fix login redirect",
        workspaceKind: "worktree",
        repositoryRoot: REPOSITORY_ROOT,
      };
      const board = await open({ releaseApproval: "manual", items: [held, ready, schema] });
      try {
        const ship = [...board.container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Approve & Merge"),
        )!;
        await act(async () => ship.click());
        expect(fixture.shipRelease).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, itemIds: ["ready"], repositoryRoot: REPOSITORY_ROOT },
        });
        expect(toasts).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Merging 1 item",
            actionProps: expect.objectContaining({ children: "Show held" }),
            description: expect.stringContaining(
              'Left out, held on purpose: "Build dashboard card" (Merges after Add shared schema: needs the new field).',
            ),
          }),
        );
      } finally {
        await board.close();
      }
    });

    it("sets each of the three conditions from the card's menu", async () => {
      const building: VibeItem = {
        ...makeItem("building", "working"),
        title: "Build dashboard card",
        workspaceKind: "worktree",
      };
      const board = await open({
        releaseApproval: "manual",
        maxConcurrentAgents: 3,
        items: [
          building,
          schema,
          { ...schema, itemId: "api" as VibeItemId, title: "Ship the API" },
          landed,
        ],
      });
      const sent = () => fixture.setMergeAfter.mock.lastCall?.[0] as { readonly input: unknown };
      try {
        await board.pick("building", "Merge after…");
        // Neither the ticket itself nor one that already landed can be waited for.
        const offered = [...dialog().querySelectorAll('[role="group"] label')].map(
          (label) => label.textContent,
        );
        expect(offered).toEqual(["Add shared schemaIn progress", "Ship the APIIn progress"]);
        await press("Hold merge");
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
          "Choose at least one ticket.",
        );
        expect(fixture.setMergeAfter).not.toHaveBeenCalled();
        await act(async () => labelled("Add shared schema", '[type="checkbox"]').click());
        await act(async () => labelled("Ship the API", '[type="checkbox"]').click());
        await type(labelled("Reason", "input"), " needs both ");
        await press("Hold merge");
        expect(sent()).toEqual({
          environmentId: ENV_ID,
          input: {
            itemId: "building",
            condition: { kind: "items", itemIds: ["schema", "api"] },
            reason: "needs both",
            mergeWhenMet: false,
          },
        });
        expect(dialog()).toBeNull();

        await board.pick("building", "Merge after…");
        await act(async () => labelled("At a date and time", '[role="radio"]').click());
        await press("Hold merge");
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
          "Pick a date and time first.",
        );
        await type(labelled("Not before", "input"), "2026-12-09T09:00");
        await press("Hold merge");
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
          "Pick a time in the future.",
        );
        await type(labelled("Not before", "input"), "2026-12-28T09:00");
        await act(async () => labelled("Merge by itself", '[type="checkbox"]').click());
        await press("Hold merge");
        expect(sent().input).toEqual({
          itemId: "building",
          condition: { kind: "time", at: new Date(2026, 11, 28, 9).toISOString() },
          mergeWhenMet: true,
        });

        await board.pick("building", "Merge after…");
        await act(async () => labelled("When someone releases it", '[role="radio"]').click());
        await press("Hold merge");
        expect(sent().input).toEqual({
          itemId: "building",
          condition: { kind: "release" },
          mergeWhenMet: false,
        });
      } finally {
        await board.close();
      }
    });

    it("keeps the dialog open with the reason when the hold is refused", async () => {
      const board = await open({ items: [{ ...held, mergeAfter: null }, schema] });
      fixture.setMergeAfter.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("These tickets would wait for each other.")),
      });
      try {
        await board.pick("held", "Merge after…");
        // This board merges by itself, so there is nothing to approve.
        expect(dialog().textContent).not.toContain("Merge by itself");
        await act(async () => labelled("Add shared schema", '[type="checkbox"]').click());
        await press("Hold merge");
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
          "These tickets would wait for each other.",
        );
      } finally {
        await board.close();
      }
    });

    it("opens a hold as it was set, and lifts it from the menu", async () => {
      const board = await open({ items: [held, schema] });
      try {
        await board.pick("held", "Change merge hold…");
        expect(
          labelled("Add shared schema", '[role="checkbox"]').getAttribute("aria-checked"),
        ).toBe("true");
        expect(labelled<HTMLInputElement>("Reason", "input").value).toBe("needs the new field");
        await press("Cancel");
        expect(fixture.setMergeAfter).not.toHaveBeenCalled();
        await board.pick("held", "Lift merge hold");
        expect(fixture.liftMergeAfter).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "held" },
        });
      } finally {
        await board.close();
      }
    });

    const groupOf = (...members: ReadonlyArray<readonly [VibeItem, boolean]>) => ({
      groupId: "group-1" as VibeMergeGroupId,
      members: members.map(([{ itemId, title }, ready]) => ({ itemId, title, ready })),
      reason: "one release",
      setBy,
      setAt,
    });
    const passed: VibeItem = { ...held, mergeAfter: null };

    it("waits for its merge group with one quiet line, and is not offered to ship", async () => {
      const mergeGroup = groupOf([passed, true], [schema, false]);
      const board = await open({
        releaseApproval: "manual",
        items: [
          { ...passed, mergeGroup },
          { ...schema, mergeGroup },
        ],
      });
      try {
        const line = board.find("vibe-item-merge-group-held")!;
        expect(line.textContent).toBe("Merges together with Add shared schema: one release");
        expect(board.find("vibe-item-merge-group-schema")?.textContent).toBe(
          "Merges together with Build dashboard card: one release",
        );
        expect(line.parentElement!.textContent).not.toContain("Ready to merge");
        expect(board.find("vibe-item-stuck-wait-held")).toBeNull();
        expect(board.find("vibe-board-release-banner")).toBeNull();
        expect(board.container.textContent).not.toMatch(/\d+ ready to merge/u);
      } finally {
        await board.close();
      }
    });

    it("names the grouped ticket that needs the owner", async () => {
      const mergeGroup = groupOf([passed, true], [schema, false]);
      const stopped: VibeItem = {
        ...schema,
        status: "needs-you",
        attention: { kind: "merge-blocked", message: "The check failed.", at: setAt },
        mergeGroup,
      };
      const board = await open({ items: [{ ...passed, mergeGroup }, stopped] });
      try {
        const badge = board.find("vibe-item-stuck-wait-held")!;
        expect(badge.textContent).toBe("Merges together with Add shared schema · Needs you");
        expect(board.find("vibe-item-merge-group-held")).toBeNull();
      } finally {
        await board.close();
      }
    });

    it("keeps the group's line when a ticket outside the group is what holds it up", async () => {
      const mergeGroup = groupOf([passed, true], [schema, false]);
      const blocker: VibeItem = {
        ...makeItem("blocker", "needs-you"),
        title: "Repair the build",
        mergePriority: true,
        attention: { kind: "turn-failed", message: "It stopped.", at: setAt },
      };
      const queued: VibeItem = { ...schema, status: "queued", mergeGroup };
      const board = await open({ items: [{ ...passed, mergeGroup }, queued, blocker] });
      try {
        expect(board.find("vibe-item-stuck-wait-held")?.textContent).toBe(
          "Held up by Repair the build · Needs you",
        );
        expect(board.find("vibe-item-merge-group-held")?.textContent).toBe(
          "Merges together with Add shared schema: one release",
        );
      } finally {
        await board.close();
      }
    });

    it("ships a complete group whole, and names one it leaves out", async () => {
      const toasts = vi.spyOn(toastManager, "add");
      const ready = (id: string, title: string): VibeItem => ({
        ...passed,
        itemId: id as VibeItemId,
        title,
      });
      const [one, two] = [ready("one", "Add the parser"), ready("two", "Add the form")];
      const complete = groupOf([one, true], [two, true]);
      const waiting = groupOf([passed, true], [schema, false]);
      const board = await open({
        releaseApproval: "manual",
        items: [
          { ...one, mergeGroup: complete },
          { ...two, mergeGroup: complete },
          { ...passed, mergeGroup: waiting },
          { ...schema, mergeGroup: waiting },
        ],
      });
      try {
        const ship = [...board.container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Approve & Merge"),
        )!;
        await act(async () => ship.click());
        expect(fixture.shipRelease).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: {
            projectId: PROJECT_ID,
            itemIds: ["one", "two"],
            repositoryRoot: REPOSITORY_ROOT,
          },
        });
        expect(toasts).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Merging 2 items",
            description: expect.stringContaining(
              'Left out until their whole group is ready: "Build dashboard card" (Merges together with Add shared schema: one release).',
            ),
          }),
        );
      } finally {
        await board.close();
      }
    });

    it("sets, changes and undoes a merge group from the card's menu", async () => {
      const building: VibeItem = { ...passed, status: "working" };
      const parser: VibeItem = {
        ...schema,
        itemId: "parser" as VibeItemId,
        title: "Add the parser",
      };
      const elsewhere: VibeItem = {
        ...schema,
        itemId: "elsewhere" as VibeItemId,
        title: "Kept elsewhere",
        repositoryRoot: "/Users/me/other",
      };
      const taken: VibeItem = { ...schema, itemId: "taken" as VibeItemId, title: "Taken" };
      const items = [
        building,
        schema,
        parser,
        elsewhere,
        {
          ...taken,
          mergeGroup: { ...groupOf([taken, false]), groupId: "group-2" as VibeMergeGroupId },
        },
        landed,
      ];
      const board = await open({ maxConcurrentAgents: 5, items });
      try {
        await board.pick("held", "Merge together…");
        const offered = [...dialog().querySelectorAll('[role="group"] label')].map(
          (label) => label.textContent,
        );
        // One in another group is shown but cannot be ticked; another repository's is not offered.
        expect(offered).toEqual([
          "Add shared schemaIn progress",
          "Add the parserIn progress",
          "TakenIn another group",
        ]);
        await press("Merge together");
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
          "Choose at least one ticket.",
        );
        await act(async () => labelled("Taken", '[role="checkbox"]').click());
        await act(async () => labelled("Add shared schema", '[type="checkbox"]').click());
        await type(labelled("Reason", "input"), " one release ");
        fixture.setMergeGroup.mockResolvedValueOnce({
          _tag: "Failure",
          cause: Cause.fail(new Error("These tickets would wait for themselves.")),
        });
        await press("Merge together");
        expect(fixture.setMergeGroup).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { itemId: "held", itemIds: ["schema"], reason: "one release" },
        });
        // Refused: the dialog stays, with the reason.
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
          "These tickets would wait for themselves.",
        );
        await press("Cancel");

        const mergeGroup = groupOf([building, false], [schema, false]);
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            usesWorktrees: true,
            repositoryRoot: REPOSITORY_ROOT,
            maxConcurrentAgents: 5,
            items: [{ ...building, mergeGroup }, { ...schema, mergeGroup }, parser],
          }),
        );
        await board.render();
        await board.pick("held", "Change merge group…");
        const checked = (title: string) =>
          labelled(title, '[role="checkbox"]').getAttribute("aria-checked");
        expect([checked("Add shared schema"), checked("Add the parser")]).toEqual([
          "true",
          "false",
        ]);
        await act(async () => labelled("Add the parser", '[type="checkbox"]').click());
        await press("Save");
        expect(fixture.setMergeGroup).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { itemId: "held", itemIds: ["schema", "parser"], reason: "one release" },
        });
        expect(dialog()).toBeNull();
        await board.pick("schema", "Undo merge group");
        expect(fixture.clearMergeGroup).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "schema" },
        });
      } finally {
        await board.close();
      }
    });

    const confirmation = () =>
      document.querySelector<HTMLElement>('[data-testid="vibe-merge-anyway-dialog"]');
    const answer = (label: string) =>
      act(async () =>
        [...confirmation()!.querySelectorAll("button")]
          .find((button) => button.textContent === label)!
          .click(),
      );
    const alertText = () => confirmation()!.querySelector('[role="alert"]')?.textContent;

    it("merges a held ticket anyway once its reason was confirmed, and Cancel changes nothing", async () => {
      const board = await open({ items: [held, schema] });
      try {
        await board.pick("held", "Merge anyway…");
        expect(confirmation()!.textContent).toContain(
          "Build dashboard card waits for Add shared schema: needs the new field.",
        );
        expect(confirmation()!.textContent).not.toContain("paused");
        await answer("Cancel");
        expect(confirmation()).toBeNull();
        expect(fixture.mergeAnyway).not.toHaveBeenCalled();

        await board.pick("held", "Merge anyway…");
        await answer("Merge anyway");
        expect(fixture.mergeAnyway).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "held", expectedSetAt: setAt },
        });
        expect(confirmation()).toBeNull();
        expect(fixture.liftMergeAfter).not.toHaveBeenCalled();
      } finally {
        await board.close();
      }
    });

    it("shows a hold that changed while the confirmation was open before anyone can merge", async () => {
      const replaced: VibeItem = {
        ...held,
        mergeAfter: {
          condition: { kind: "release" },
          reason: "launch day",
          mergeWhenMet: false,
          setBy,
          setAt: "2026-12-10T11:00:00.000Z",
        },
      };
      const update = async (item: VibeItem) => {
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            usesWorktrees: true,
            repositoryRoot: REPOSITORY_ROOT,
            items: [item, schema],
          }),
        );
        await board.render();
      };
      const board = await open({ items: [held, schema] });
      try {
        await board.pick("held", "Merge anyway…");
        await update(replaced);
        expect(alertText()).toContain("This hold was changed while you were reading.");
        await answer("Show new hold");
        expect(fixture.mergeAnyway).not.toHaveBeenCalled();
        expect(confirmation()!.textContent).toContain(
          "is held until someone releases it: launch day.",
        );
        expect(alertText()).toBe("");
        await answer("Merge anyway");
        expect(fixture.mergeAnyway).toHaveBeenLastCalledWith({
          environmentId: ENV_ID,
          input: { itemId: "held", expectedSetAt: "2026-12-10T11:00:00.000Z" },
        });

        // Changed so late that only the server noticed.
        await update(held);
        await board.pick("held", "Merge anyway…");
        fixture.mergeAnyway.mockImplementationOnce(async () => {
          await update(replaced);
          return { _tag: "Failure", cause: Cause.fail(new Error("The merge hold changed.")) };
        });
        await answer("Merge anyway");
        expect(alertText()).toBe("The merge hold changed.");
        expect(confirmation()!.textContent).toContain("launch day.");
        fixture.mergeAnyway.mockClear();
        await update({ ...held, mergeAfter: null });
        expect(confirmation()!.textContent).toContain("was held, but its hold has ended.");
        await answer("Merge anyway");
        expect(fixture.mergeAnyway).toHaveBeenCalledOnce();
      } finally {
        await board.close();
      }
    });

    it("says what still comes first when the board is paused or a priority ticket holds it", async () => {
      const blocker: VibeItem = {
        ...makeItem("blocker", "needs-you"),
        title: "Repair the build",
        mergePriority: true,
        attention: { kind: "turn-failed", message: "It stopped.", at: setAt },
      };
      for (const [snapshot, text] of [
        [{ status: "paused" }, "The board is paused, so it merges once the board runs again."],
        [{}, "Repair the build holds the board, so it merges after that ticket."],
      ] as const) {
        const board = await open({ ...snapshot, items: [held, schema, blocker] });
        try {
          await board.pick("held", "Merge anyway…");
          expect(confirmation()!.textContent).toContain(text);
        } finally {
          await board.close();
        }
      }
    });

    it("names the ticket that holds the board once a hold is over, and only then blames a pause", async () => {
      const over: VibeItem = { ...held, mergeAfter: { ...held.mergeAfter!, metAt: setAt } };
      const blocker: VibeItem = {
        ...makeItem("blocker", "needs-you"),
        title: "Repair the build",
        mergePriority: true,
        attention: { kind: "turn-failed", message: "It stopped.", at: setAt },
      };
      for (const [snapshot, badge] of [
        [
          { items: [over, schema, blocker] },
          "Waiting to merge behind Repair the build · Needs you",
        ],
        [{ status: "paused", items: [over, schema, blocker] }, "Ready to merge · Board paused"],
      ] as const) {
        const board = await open(snapshot);
        try {
          expect(board.find("vibe-item-stuck-wait-held")?.textContent).toBe(badge);
          expect(board.container.textContent).not.toContain("Merges when the board runs");
        } finally {
          await board.close();
        }
      }
      // A priority ticket that is being worked on needs nobody, so the card only says it waits.
      const board = await open({
        items: [over, schema, { ...blocker, status: "working", attention: null }],
      });
      try {
        expect(board.find("vibe-item-stuck-wait-held")).toBeNull();
        expect(board.find("vibe-item-merge-hold-held")).toBeNull();
        expect(
          [...board.container.querySelectorAll("span")].find(
            (span) => span.textContent === "Waiting to merge",
          )?.title,
        ).toContain("Repair the build");
      } finally {
        await board.close();
      }
    });

    it("offers Merge anyway only where nothing but the merge is left and the server has it", async () => {
      const labels = async (item: VibeItem, canMergeAnyway: boolean) => {
        const board = await open({ items: [item, schema] }, true, true, canMergeAnyway);
        try {
          await act(async () => board.find("vibe-item-more-held")!.click());
          return [...document.querySelectorAll('[role="menuitem"]')].map(
            (entry) => entry.textContent,
          );
        } finally {
          await board.close();
        }
      };
      expect(await labels(held, true)).toEqual([
        "Change merge hold…",
        "Lift merge hold",
        "Merge anyway…",
        "Merge together…",
      ]);
      expect(await labels(held, false)).not.toContain("Merge anyway…");
      expect(await labels({ ...held, status: "reviewing" }, true)).not.toContain("Merge anyway…");
      // One that merges together with others never lands without them.
      const mergeGroup = groupOf([held, false], [schema, false]);
      expect(await labels({ ...held, mergeGroup }, true)).not.toContain("Merge anyway…");
    });

    it("offers no hold on a folder board, or where the server cannot hold merges", async () => {
      for (const [snapshot, supported] of [
        [{ usesWorktrees: false }, true],
        [{ usesWorktrees: true }, false],
      ] as const) {
        const board = await open({ ...snapshot, items: [held, schema] }, supported);
        try {
          expect(board.find("vibe-item-more-held")).toBeNull();
          expect(board.find("vibe-item-more-schema")).toBeNull();
        } finally {
          await board.close();
        }
      }
    });

    describe("because another ticket contains its work", () => {
      const containedIn = (
        target: Partial<Pick<VibeItem, "title">> & {
          readonly state: "waiting" | "gone" | "landed";
        },
      ): NonNullable<VibeItem["mergeAfter"]> => ({
        condition: {
          kind: "contained",
          target: { itemId: schema.itemId, title: schema.title, ...target },
        },
        mergeWhenMet: false,
        setBy,
        setAt,
      });
      const stagedInside: VibeItem = { ...held, mergeAfter: containedIn({ state: "waiting" }) };
      const queuedInside: VibeItem = {
        ...makeItem("inside", "queued"),
        title: "Rename the field",
        workspaceKind: "worktree",
        worktreePath: "/tmp/rename-the-field",
        mergeAfter: containedIn({ state: "waiting" }),
      };
      const menu = async (
        board: Awaited<ReturnType<typeof open>>,
        id: string,
      ): Promise<ReadonlyArray<string | null>> => {
        const trigger = board.find(`vibe-item-more-${id}`);
        if (!trigger) return [];
        await act(async () => trigger.click());
        const labels = [...document.querySelectorAll('[role="menuitem"]')].map(
          (entry) => entry.textContent,
        );
        await act(async () => trigger.click());
        return labels;
      };

      it("waits in its own column with one quiet line, and nothing starts or ships it", async () => {
        const next: VibeItem = { ...makeItem("next", "queued"), workspaceKind: "worktree" };
        const board = await open({
          releaseApproval: "manual",
          maxConcurrentAgents: 3,
          items: [stagedInside, queuedInside, schema, next],
        });
        try {
          for (const id of ["held", "inside"]) {
            expect(board.find(`vibe-item-merge-hold-${id}`)?.textContent).toBe(
              "Contained in Add shared schema",
            );
            expect(board.find(`vibe-item-stuck-wait-${id}`)).toBeNull();
          }
          const canStart = (id: string) => {
            let card = board.find(`vibe-item-more-${id}`)!.parentElement!;
            while (!card.querySelector(`#vibe-item-card-${id}`)) card = card.parentElement!;
            return [...card.querySelectorAll("button")].some(
              (button) => button.textContent === "Start",
            );
          };
          expect(canStart("next")).toBe(true);
          expect(canStart("inside")).toBe(false);
          expect(board.find("vibe-board-release-banner")).toBeNull();
        } finally {
          await board.close();
        }
      });

      it("is marked with one ticket from the menu, and keeps the dialog open when refused", async () => {
        const board = await open({
          items: [
            { ...stagedInside, mergeAfter: null },
            schema,
            { ...schema, itemId: "api" as VibeItemId, title: "Ship the API" },
            landed,
          ],
        });
        try {
          await board.pick("held", "Contained in…");
          expect(
            [...dialog().querySelectorAll('[role="radiogroup"] label')].map(
              (label) => label.textContent,
            ),
          ).toEqual(["Add shared schemaIn progress", "Ship the APIIn progress"]);
          await press("Mark as contained");
          expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Choose a ticket.");
          expect(fixture.setContainedIn).not.toHaveBeenCalled();
          await act(async () => labelled("Ship the API", '[role="radio"]').click());
          await act(async () => labelled("Add shared schema", '[role="radio"]').click());
          expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("");
          fixture.setContainedIn.mockResolvedValueOnce({
            _tag: "Failure",
            cause: Cause.fail(new Error("These tickets would wait for each other.")),
          });
          await press("Mark as contained");
          expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
            "These tickets would wait for each other.",
          );
          await press("Mark as contained");
          expect(fixture.setContainedIn).toHaveBeenLastCalledWith({
            environmentId: ENV_ID,
            input: { itemId: "held", containedInItemId: "schema" },
          });
          expect(dialog()).toBeNull();
        } finally {
          await board.close();
        }
      });

      it("is changed and undone from the menu", async () => {
        const board = await open({ items: [stagedInside, queuedInside, schema] });
        try {
          expect(await menu(board, "held")).toEqual([
            "Change “Contained in”…",
            "Undo “Contained in”",
          ]);
          await board.pick("inside", "Change “Contained in”…");
          expect(labelled("Add shared schema", '[role="radio"]').getAttribute("aria-checked")).toBe(
            "true",
          );
          await press("Cancel");
          expect(fixture.setContainedIn).not.toHaveBeenCalled();
          await board.pick("inside", "Undo “Contained in”");
          expect(fixture.setContainedIn).toHaveBeenCalledExactlyOnceWith({
            environmentId: ENV_ID,
            input: { itemId: "inside", containedInItemId: null },
          });
        } finally {
          await board.close();
        }
      });

      it("offers the mark only where it can be set", async () => {
        const board = await open({
          maxConcurrentAgents: 3,
          items: [held, schema, { ...queuedInside, mergeAfter: null }],
        });
        try {
          expect(await menu(board, "held")).not.toContain("Contained in…");
          expect(await menu(board, "schema")).toEqual(["Merge after…", "Merge together…"]);
          expect(await menu(board, "inside")).toEqual([
            "Merge after…",
            "Contained in…",
            "Merge together…",
          ]);
        } finally {
          await board.close();
        }

        // One that merges together with others lands with them, not inside another ticket.
        const mergeGroup = groupOf([queuedInside, false], [schema, false]);
        const grouped = await open({
          items: [{ ...queuedInside, mergeAfter: null, mergeGroup }, schema],
        });
        try {
          expect(await menu(grouped, "inside")).toEqual([
            "Merge after…",
            "Change merge group…",
            "Undo merge group",
          ]);
        } finally {
          await grouped.close();
        }

        // A computer on an older version can hold merges, but does not know the mark.
        const older = await open(
          { items: [{ ...queuedInside, mergeAfter: null }, schema] },
          true,
          false,
        );
        try {
          expect(await menu(older, "inside")).toEqual(["Merge after…", "Merge together…"]);
        } finally {
          await older.close();
        }
      });

      defineTest.runIf(inBrowser)(
        "keeps the line, the menu and the dialog inside the screen from desktop to 320px",
        async () => {
          const { page, userEvent } = await import("vite-plus/test/browser");
          await import("../../index.css");
          const title = "Add the shared schema every dashboard card reads its numbers from";
          const board = await open({
            releaseApproval: "manual",
            items: [
              { ...stagedInside, mergeAfter: containedIn({ state: "waiting", title }) },
              { ...queuedInside, mergeAfter: containedIn({ state: "waiting", title }) },
              { ...schema, title },
              ...["one", "two", "three", "four", "five", "six", "seven", "eight"].map((id) => ({
                ...makeItem(id, "queued"),
                title: `Follow-up ${id} with-one-very-long-word-that-has-no-space-to-break-at`,
                workspaceKind: "worktree" as const,
              })),
            ],
          });
          const within = (inner: Element, outer: { left: number; right: number }) => {
            const box = inner.getBoundingClientRect();
            expect(box.width).toBeGreaterThan(0);
            expect(box.left).toBeGreaterThanOrEqual(outer.left - 1);
            expect(box.right).toBeLessThanOrEqual(outer.right + 1);
          };
          const lane = (label: string) =>
            [...board.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
              tab.textContent?.startsWith(label),
            )!;
          const pointer = await createPointer();
          try {
            for (const width of [1280, 430, 375, 320]) {
              await act(async () => page.viewport(width, 760));
              await board.render();
              for (const [id, column] of [
                ["inside", "Queue"],
                ["held", "Staged"],
              ] as const) {
                if (width < 768) await act(async () => lane(column).click());
                const line = board.find(`vibe-item-merge-hold-${id}`)!;
                expect(line.textContent).toBe(`Contained in ${title}`);
                const card = board.card(id);
                within(line, card.getBoundingClientRect());
                expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
                // Two lines at most.
                expect(line.getBoundingClientRect().height).toBeLessThanOrEqual(48);
                expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

                // The "…" button on a wide screen, and the card's own menu on a phone. Never both.
                const triggers = [
                  board.find(`vibe-item-more-${id}`),
                  ...(id === "inside"
                    ? board.container.querySelectorAll<HTMLElement>(
                        '[aria-label="Reorder or move Rename the field"]',
                      )
                    : []),
                ].filter((trigger) => trigger?.checkVisibility());
                expect(triggers).toHaveLength(1);
                await pointer.click(centerOf(triggers[0]!));
                const entries = await vi.waitFor(() => {
                  const found = [
                    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
                  ].filter((entry) => entry.checkVisibility());
                  expect(found.map((entry) => entry.textContent)).toContain("Undo “Contained in”");
                  return found;
                });
                expect(entries.map((entry) => entry.textContent)).not.toContain("Start now");
                await settle(200);
                for (const entry of entries) within(entry, { left: 0, right: width });
                const change = entries.find(
                  (entry) => entry.textContent === "Change “Contained in”…",
                )!;
                change.scrollIntoView({ block: "nearest" });
                await pointer.click(centerOf(change));
                await vi.waitFor(() => expect(dialog()).not.toBeNull());
                await settle(300);

                const box = dialog().getBoundingClientRect();
                within(dialog(), { left: 0, right: width });
                expect(box.bottom).toBeLessThanOrEqual(761);
                for (const element of dialog().querySelectorAll("*")) {
                  if (!(element instanceof HTMLElement) || !element.checkVisibility()) continue;
                  if (getComputedStyle(element).position === "fixed" || element.matches("input")) {
                    continue;
                  }
                  if (element.getBoundingClientRect().width > 1) within(element, box);
                }
                // The dot and the title both choose, and choosing one lets go of the other.
                const current = labelled(title, '[role="radio"]');
                const next = labelled("Follow-up one", '[role="radio"]');
                expect(current.getAttribute("aria-checked")).toBe("true");
                // A long list opens with the current choice in sight.
                const list = dialog().querySelector('[role="radiogroup"]')!.getBoundingClientRect();
                expect(current.getBoundingClientRect().top).toBeGreaterThanOrEqual(list.top);
                expect(current.getBoundingClientRect().bottom).toBeLessThanOrEqual(list.bottom);
                next.scrollIntoView({ block: "nearest" });
                await pointer.click(centerOf(next));
                expect(next.getAttribute("aria-checked")).toBe("true");
                expect(current.getAttribute("aria-checked")).toBe("false");
                const titleText = [...current.closest("label")!.children].find(
                  (child) => child.textContent === title,
                )!;
                titleText.scrollIntoView({ block: "nearest" });
                await pointer.click(centerOf(titleText));
                expect(current.getAttribute("aria-checked")).toBe("true");
                await act(async () => userEvent.keyboard("{ArrowDown}"));
                expect(current.getAttribute("aria-checked")).toBe("false");
                await act(async () => userEvent.keyboard("{Escape}"));
                await vi.waitFor(() => expect(dialog()).toBeNull());
                await vi.waitFor(() =>
                  expect(document.activeElement?.id).toBe(`vibe-item-card-${id}`),
                );
              }
            }
          } finally {
            await board.close();
          }
        },
        60_000,
      );
    });

    defineTest.runIf(inBrowser)(
      "keeps a merge group's line, menu and dialog inside the screen from desktop to 320px",
      async () => {
        const { page, userEvent } = await import("vite-plus/test/browser");
        await import("../../index.css");
        const long = "Add the shared schema every dashboard card reads its numbers from";
        const mate: VibeItem = { ...schema, title: long };
        const third: VibeItem = { ...schema, itemId: "api" as VibeItemId, title: "Ship the API" };
        const mergeGroup = {
          ...groupOf([passed, true], [mate, false], [third, false]),
          reason: "the dashboard only makes sense with both of them",
        };
        const board = await open({
          releaseApproval: "manual",
          items: [passed, mate, third].map((entry) => ({ ...entry, mergeGroup })),
        });
        const pointer = await createPointer();
        const within = (inner: Element, left: number, right: number) => {
          const box = inner.getBoundingClientRect();
          expect(box.width).toBeGreaterThan(0);
          expect(box.left).toBeGreaterThanOrEqual(left - 1);
          expect(box.right).toBeLessThanOrEqual(right + 1);
        };
        try {
          for (const width of [1280, 430, 375, 320]) {
            await act(async () => page.viewport(width, 760));
            await board.render();
            if (width < 768) {
              const lane = [...board.container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
                (tab) => tab.textContent?.startsWith("Staged"),
              )!;
              await act(async () => lane.click());
            }
            const line = board.find("vibe-item-merge-group-held")!;
            const card = line.parentElement!.getBoundingClientRect();
            within(line, Math.max(0, card.left), Math.min(width, card.right));
            expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
            expect(line.getBoundingClientRect().height).toBeLessThanOrEqual(48);
            expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

            const more = board.find("vibe-item-more-held")!;
            expect(more.checkVisibility()).toBe(true);
            await pointer.click(centerOf(more));
            const entry = await vi.waitFor(() => {
              const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                (candidate) => candidate.textContent === "Change merge group…",
              );
              expect(found?.checkVisibility()).toBe(true);
              return found!;
            });
            await settle(200);
            within(entry, 0, width);
            await pointer.click(centerOf(entry));
            await vi.waitFor(() => expect(dialog()).not.toBeNull());
            await settle(300);
            within(dialog(), 0, width);
            expect(dialog().scrollWidth).toBeLessThanOrEqual(dialog().clientWidth);
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() => expect(dialog()).toBeNull());
            await vi.waitFor(() => expect(document.activeElement?.id).toBe("vibe-item-card-held"));
          }
        } finally {
          await board.close();
        }
      },
      40_000,
    );

    defineTest.runIf(inBrowser)(
      "keeps the quiet line, the menu and the dialog inside the screen from desktop to 320px",
      async () => {
        const { page, userEvent } = await import("vite-plus/test/browser");
        await import("../../index.css");
        const long = "Add the shared schema every dashboard card reads its numbers from";
        const board = await open({
          releaseApproval: "manual",
          items: [
            {
              ...held,
              mergeAfter: {
                ...held.mergeAfter!,
                condition: {
                  kind: "items",
                  targets: [
                    { itemId: "schema" as VibeItemId, title: long, state: "waiting" },
                    { itemId: "api" as VibeItemId, title: "Ship the API", state: "waiting" },
                  ],
                },
              },
            },
            { ...schema, title: long },
            { ...schema, itemId: "api" as VibeItemId, title: "Ship the API" },
            ...(
              [
                ["timed", { kind: "time", at: new Date(2026, 11, 28, 9).toISOString() }],
                ["gated", { kind: "release" }],
              ] as const
            ).map(([id, condition]) => ({
              ...held,
              itemId: id as VibeItemId,
              title: `Raise the prices ${id}`,
              mergeAfter: { ...held.mergeAfter!, condition, reason: "waits for the launch" },
            })),
            ...["one", "two", "three", "four", "five"].map((id) => ({
              ...makeItem(id, "queued"),
              title: `Follow-up ${id}`,
              workspaceKind: "worktree" as const,
            })),
          ],
        });
        const within = (inner: Element, outer: { left: number; right: number }) => {
          const box = inner.getBoundingClientRect();
          expect(box.width).toBeGreaterThan(0);
          expect(box.left).toBeGreaterThanOrEqual(outer.left - 1);
          expect(box.right).toBeLessThanOrEqual(outer.right + 1);
        };
        const lane = (label: string) =>
          [...board.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
            tab.textContent?.startsWith(label),
          )!;
        const pointer = await createPointer();
        try {
          for (const width of [1280, 430, 375, 320]) {
            await act(async () => page.viewport(width, 760));
            await board.render();
            if (width < 768) await act(async () => lane("Staged").click());
            const card = board.card("held");
            const bounds = card.getBoundingClientRect();
            for (const id of ["held", "timed", "gated"]) {
              const line = board.find(`vibe-item-merge-hold-${id}`)!;
              within(line, bounds);
              expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
              // Two lines at most.
              expect(line.getBoundingClientRect().height).toBeLessThanOrEqual(48);
            }
            expect(board.find("vibe-item-merge-hold-timed")?.textContent).toMatch(
              /^Merges \D*28.*9:00.*: waits for the launch$/u,
            );
            expect(board.find("vibe-item-merge-hold-gated")?.textContent).toBe(
              "Merge held until released: waits for the launch",
            );
            expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

            // The card's own menu on a phone, the "…" button on a wider screen. Never both.
            const triggers = [
              ...card.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]'),
            ].filter((trigger) => trigger.checkVisibility());
            expect(triggers).toHaveLength(1);
            await pointer.click(centerOf(triggers[0]!));
            const entry = await vi.waitFor(() => {
              const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                (candidate) => candidate.textContent === "Change merge hold…",
              );
              expect(found?.checkVisibility()).toBe(true);
              return found!;
            });
            await settle(200);
            within(entry, { left: 0, right: width });
            await pointer.click(centerOf(entry));
            await vi.waitFor(() => expect(dialog()).not.toBeNull());
            await settle(300);

            // A press on the box and one on the title each count once.
            const box = labelled("Ship the API", '[role="checkbox"]');
            const titleText = [...box.closest("label")!.children].find(
              (child) => child.textContent === "Ship the API",
            );
            expect(box.getAttribute("aria-checked")).toBe("true");
            await pointer.click(centerOf(box));
            expect(box.getAttribute("aria-checked")).toBe("false");
            await pointer.click(centerOf(titleText!));
            expect(box.getAttribute("aria-checked")).toBe("true");

            for (const label of [
              "After other tickets land",
              "At a date and time",
              "When someone releases it",
            ]) {
              await act(async () => labelled(label, '[role="radio"]').click());
              await settle(50);
              within(dialog(), { left: 0, right: width });
              expect(dialog().getBoundingClientRect().bottom).toBeLessThanOrEqual(761);
              for (const element of dialog().querySelectorAll("*")) {
                if (!(element instanceof HTMLElement) || !element.checkVisibility()) continue;
                if (getComputedStyle(element).position === "fixed" || element.matches("input")) {
                  continue;
                }
                const rect = element.getBoundingClientRect();
                if (rect.width > 1) within(element, dialog().getBoundingClientRect());
              }
            }
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() => expect(dialog()).toBeNull());
            await vi.waitFor(() => expect(document.activeElement?.id).toBe("vibe-item-card-held"));

            // A queued card has a menu of its own on a phone, and the entry is in there.
            if (width < 768) await act(async () => lane("Queue").click());
            const queued = document.getElementById("vibe-item-card-one")!;
            const reorder = board.container.querySelector<HTMLElement>(
              '[aria-label="Reorder or move Follow-up one"]',
            )!;
            const more = board.find("vibe-item-more-one")!;
            expect(more.checkVisibility()).toBe(width >= 768);
            const opener = width < 768 ? reorder : more;
            await pointer.click(centerOf(opener));
            const start = await vi.waitFor(() => {
              const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
                (candidate) => candidate.textContent === "Merge after…",
              );
              expect(found).toHaveLength(1);
              expect(found[0]!.checkVisibility()).toBe(true);
              return found[0]!;
            });
            await settle(200);
            within(start, { left: 0, right: width });
            await pointer.click(centerOf(start));
            await vi.waitFor(() => expect(dialog().textContent).toContain("Follow-up one"));
            await settle(300);
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() => expect(dialog()).toBeNull());
            await vi.waitFor(() => expect(document.activeElement).toBe(queued));
          }
        } finally {
          await board.close();
        }
      },
      40_000,
    );
  });

  defineTest.runIf(inBrowser)(
    "keeps a stuck card, its actions and the time control readable from desktop to 320px",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const targetId = "stuck-target" as VibeItemId;
      const title = "Add the shared schema every dashboard card reads its numbers from";
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          autoDequeue: false,
          autoDequeueResumesAt: "2099-12-25T09:00:00.000Z",
          items: [
            {
              ...makeItem("stuck-waiter", "waiting-merge"),
              title: "Build the dashboard card",
              mergeWait: {
                targetItemId: targetId,
                targetItemTitle: title,
                reason: null,
                state: "waiting",
                resolution: null,
                requestedAt: "2026-12-10T10:00:00.000Z",
                readyAt: null,
              },
            },
            { ...makeItem(targetId, "queued"), title },
          ],
        }),
      );
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const board = renderBoard(container);
      const find = (testId: string) =>
        container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
      const lane = (label: string) =>
        [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
          tab.textContent?.startsWith(label),
        )!;
      const within = (inner: Element, outer: { left: number; right: number }) => {
        const box = inner.getBoundingClientRect();
        expect(box.width).toBeGreaterThan(0);
        expect(box.left).toBeGreaterThanOrEqual(outer.left - 1);
        expect(box.right).toBeLessThanOrEqual(outer.right + 1);
      };
      try {
        for (const width of [1280, 430, 390, 320]) {
          await act(async () => page.viewport(width, 760));
          await board.render();
          if (width < 768) await act(async () => lane("In progress").click());
          const card = document.getElementById("vibe-item-card-stuck-waiter")!.parentElement!;
          const bounds = card.getBoundingClientRect();
          const badge = find("vibe-item-stuck-wait-stuck-waiter");
          within(badge, bounds);
          // The title gives way first, so what is needed is always whole.
          const need = badge.lastElementChild as HTMLElement;
          expect(need.textContent).toContain("Needs Start");
          within(need, badge.getBoundingClientRect());
          within(find("vibe-item-unblock-stuck-waiter"), bounds);
          within(find("vibe-item-clear-merge-wait-stuck-waiter"), bounds);
          // Shortened text keeps its descenders.
          for (const text of card.querySelectorAll(".truncate")) {
            expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight);
          }

          if (width < 768) await act(async () => lane("Queue").click());
          const timer = find("vibe-auto-dequeue-timer");
          within(timer, { left: 0, right: width });
          expect(timer.getBoundingClientRect().height).toBeLessThanOrEqual(24);
          await act(async () => timer.click());
          await vi.waitFor(() =>
            within(document.querySelector('[data-slot="popover-popup"]')!, {
              left: 0,
              right: width,
            }),
          );
          await act(async () => timer.click());
          await vi.waitFor(() =>
            expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull(),
          );
        }
      } finally {
        await board.unmount();
        container.remove();
      }
    },
    20_000,
  );

  describe("the time that ends Manual dequeue", () => {
    const withTimer = async (
      autoDequeueResumesAt: string | null | undefined,
      run: (trigger: () => HTMLButtonElement | null, container: HTMLElement) => Promise<void>,
      autoDequeue = false,
    ) => {
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          autoDequeue,
          ...(autoDequeueResumesAt !== undefined ? { autoDequeueResumesAt } : {}),
        }),
      );
      const container = document.createElement("div");
      document.body.appendChild(container);
      const board = renderBoard(container);
      try {
        await board.render();
        await run(
          () =>
            container.querySelector<HTMLButtonElement>('[data-testid="vibe-auto-dequeue-timer"]'),
          container,
        );
      } finally {
        await board.unmount();
        container.remove();
      }
    };
    const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
    const press = (label: string) =>
      act(async () => {
        const button = [...popup()!.querySelectorAll("button")].find((entry) =>
          entry.textContent?.startsWith(label),
        );
        if (!button) throw new Error(`Missing "${label}"`);
        button.click();
      });

    it("is offered only on Manual, and only by servers that can keep it", async () => {
      await withTimer(null, async (trigger) => expect(trigger()).toBeNull(), true);
      await withTimer(undefined, async (trigger) => expect(trigger()).toBeNull());
      await withTimer(null, async (trigger) => expect(trigger()?.textContent).toBe("Until…"));
    });

    it("saves a preset, and stays open with the reason when that fails", async () => {
      await withTimer(null, async (trigger) => {
        await act(async () => trigger()!.click());
        fixture.updateBoard.mockResolvedValueOnce({
          _tag: "Failure",
          cause: Cause.fail(new Error("Choose a time in the future to turn Auto-dequeue back on.")),
        } as never);
        await press("In 1 hour");
        expect(popup()?.querySelector('[role="alert"]')?.textContent).toContain("in the future");

        await press("Set");
        expect(popup()?.querySelector('[role="alert"]')?.textContent).toBe(
          "Pick a date and time first.",
        );

        fixture.updateBoard.mockClear();
        await press("Tomorrow");
        expect(fixture.updateBoard).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, autoDequeueResumesAt: expect.any(String) },
        });
        await vi.waitFor(() => expect(trigger()?.getAttribute("aria-expanded")).toBe("false"));
      });
    });

    it("shows the saved time and clears it", async () => {
      await withTimer("2099-01-05T09:00:00.000Z", async (trigger) => {
        expect(trigger()?.textContent).toMatch(/^Until Jan \d, /u);
        await act(async () => trigger()!.click());
        await press("Clear time");
        expect(fixture.updateBoard).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, autoDequeueResumesAt: null },
        });
      });
    });
  });

  it("decodes and renders a board snapshot with an unrecognized future item status in In progress without crashing", async () => {
    const decoded = decodeVibeBoardStreamItem({
      kind: "snapshot",
      snapshot: {
        ...makeSnapshot({
          items: [makeItem("item-queued-1", "queued")],
        }),
        items: [
          makeItem("item-queued-1", "queued"),
          {
            ...makeItem("item-future-1", "working"),
            title: "Canary rollout check",
            status: "waiting-deploy",
          },
        ],
      },
    });
    if (decoded.kind !== "snapshot") throw new Error("Expected a whole board.");
    fixture.boardResult = AsyncResult.success(decoded.snapshot);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      expect(container.textContent).not.toContain("Could not load Vibe board");
      expect(container.textContent).toContain("Canary rollout check");

      const badge = container.querySelector<HTMLElement>(
        '[data-testid="vibe-item-unknown-status-item-future-1"]',
      );
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe("Waiting deploy");
      expect(badge?.dataset.vibeStatus).toBe("waiting-deploy");
      expect(badge?.title).toContain("waiting-deploy");

      // Placed in the In progress column and excludes unsafe Stop/Steer controls
      const inProgressHeading = [...container.querySelectorAll("span")].find(
        (span) => span.textContent?.trim() === "In progress",
      );
      expect(inProgressHeading).toBeDefined();
      const inProgressColumn = inProgressHeading?.closest("div.flex.flex-col");
      expect(inProgressColumn).not.toBeNull();
      expect(inProgressColumn?.textContent).toContain("Canary rollout check");
      expect(container.querySelector('[aria-label="Steer Canary rollout check"]')).toBeNull();
      expect(container.querySelector('[aria-label*="Stop Canary rollout check"]')).toBeNull();

      // Opening the card opens the item details dialog for the unrecognized-status item
      const cardButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.includes("Canary rollout check"),
      );
      expect(cardButton).toBeDefined();
      await act(async () => cardButton?.click());
      const detailDialog = container.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Item details"]',
      );
      expect(detailDialog).not.toBeNull();
      expect(detailDialog?.textContent).toContain("Canary rollout check");
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser geometry keeps unknown-status fallback badges compact and load error copy within bounds across desktop/mobile and light/dark themes",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const decoded = decodeVibeBoardStreamItem({
        kind: "snapshot",
        snapshot: {
          ...makeSnapshot({ items: [] }),
          items: [
            {
              ...makeItem("item-future-geo", "working"),
              title: "Canary rollout verification",
              status: "waiting-external-compliance-verification",
            },
          ],
        },
      });
      if (decoded.kind !== "snapshot") throw new Error("Expected a whole board.");
      fixture.boardResult = AsyncResult.success(decoded.snapshot);

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const hadDarkClass = document.documentElement.classList.contains("dark");
      try {
        for (const theme of ["light", "dark"] as const) {
          document.documentElement.classList.toggle("dark", theme === "dark");

          // Desktop width
          await act(async () => page.viewport(1280, 800));
          await render();
          const desktopBadge = container.querySelector<HTMLElement>(
            '[data-testid="vibe-item-unknown-status-item-future-geo"]',
          )!;
          expect(desktopBadge).not.toBeNull();
          const desktopBadgeRect = desktopBadge.getBoundingClientRect();
          const desktopCardRect = desktopBadge.closest("button")!.getBoundingClientRect();
          expect(desktopBadgeRect.height).toBeGreaterThanOrEqual(14);
          expect(desktopBadgeRect.height).toBeLessThanOrEqual(24);
          expect(desktopBadgeRect.right).toBeLessThanOrEqual(desktopCardRect.right + 1);

          // Narrow mobile width
          await act(async () => page.viewport(375, 760));
          await render();
          await act(async () => page.getByRole("tab", { name: /^In progress/ }).click());
          const mobileBadge = container.querySelector<HTMLElement>(
            '[data-testid="vibe-item-unknown-status-item-future-geo"]',
          )!;
          expect(mobileBadge).not.toBeNull();
          const mobileBadgeRect = mobileBadge.getBoundingClientRect();
          const mobileCardRect = mobileBadge.closest("button")!.getBoundingClientRect();
          expect(mobileBadgeRect.height).toBeGreaterThanOrEqual(14);
          expect(mobileBadgeRect.height).toBeLessThanOrEqual(24);
          expect(mobileBadgeRect.right).toBeLessThanOrEqual(mobileCardRect.right + 1);
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(376);
        }

        // Verify load error copy fits cleanly without overflow on narrow mobile
        fixture.boardResult = AsyncResult.fail(new Error("Connection lost"));
        await act(async () => page.viewport(375, 760));
        await render();
        expect(container.textContent).toContain("Could not load Vibe board");
        expect(container.textContent).toContain(
          "Either this app or the host running this project may need an update.",
        );
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(376);
      } finally {
        document.documentElement.classList.toggle("dark", hadDarkClass);
        await unmount();
        container.remove();
      }
    },
  );

  it("offers a compact phone-only New item button in the Queue lane header that opens the New item dialog", async () => {
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [makeItem("queued-1", "queued")] }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const newItem = container.querySelector<HTMLButtonElement>(
        '[data-slot="vibe-queue-column-header"] [data-testid="vibe-queue-mobile-new-item"]',
      )!;
      expect(newItem.textContent?.trim()).toBe("New item");
      expect(newItem.classList.contains("md:hidden")).toBe(true);
      expect(newItem.className).not.toMatch(/\b(min-h-11|h-11|size-11)\b/);
      expect(document.querySelector("#vibe-auto-prompt")).toBeNull();
      await act(async () => newItem.click());
      expect(document.querySelector("#vibe-auto-prompt")).not.toBeNull();
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "browser opens the New item dialog from the phone Queue lane header, and from the board menu on another lane",
    async () => {
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ items: [makeItem("queued-1", "queued")] }),
      );
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const expectDialogThenDismiss = async () => {
        await vi.waitFor(() => expect(document.querySelector("#vibe-auto-prompt")).not.toBeNull());
        await act(async () => userEvent.keyboard("{Escape}"));
        await vi.waitFor(() => expect(document.querySelector("#vibe-auto-prompt")).toBeNull());
      };
      try {
        await act(async () => page.viewport(390, 844));
        await render();
        await act(async () => page.getByRole("tab", { name: /^Queue/ }).click());
        await act(async () => page.getByTestId("vibe-queue-mobile-new-item").click());
        await expectDialogThenDismiss();

        await act(async () => page.getByRole("tab", { name: /^In progress/ }).click());
        await act(async () => page.getByTestId("vibe-board-mobile-menu-toggle").click());
        const menuNewItem = [
          ...document.querySelectorAll<HTMLButtonElement>("#vibe-board-mobile-menu button"),
        ].find((button) => button.innerText.trim() === "New item")!;
        await act(async () => userEvent.click(menuNewItem));
        await expectDialogThenDismiss();
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry verifies Queue Auto-dequeue and Done Auto-merge / Auto-deploy toggles match in light/dark themes and stay compact without overflow or overlap across desktop and mobile",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const hadDarkClass = document.documentElement.classList.contains("dark");
      document.documentElement.classList.add("no-transitions");

      const assertHeaderControlsClean = (header: HTMLElement, contextLabel: string) => {
        const headerRect = header.getBoundingClientRect();
        expect(headerRect.width, `${contextLabel}: header visible`).toBeGreaterThan(0);
        expect(
          header.scrollWidth,
          `${contextLabel}: header must not overflow horizontally`,
        ).toBeLessThanOrEqual(header.clientWidth + 1);

        const buttons = [...header.querySelectorAll<HTMLButtonElement>("button")].filter((btn) => {
          const rect = btn.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        expect(buttons.length, `${contextLabel}: visible buttons`).toBeGreaterThan(0);
        for (let i = 0; i < buttons.length; i += 1) {
          const btn = buttons[i]!;
          const rect = btn.getBoundingClientRect();
          expect(rect.left, `${contextLabel}: button inside header left`).toBeGreaterThanOrEqual(
            headerRect.left - 0.5,
          );
          expect(rect.right, `${contextLabel}: button inside header right`).toBeLessThanOrEqual(
            headerRect.right + 0.5,
          );
          expect(
            rect.height,
            `${contextLabel}: button stays compact (not bloated)`,
          ).toBeLessThanOrEqual(26);
          for (let j = i + 1; j < buttons.length; j += 1) {
            const otherRect = buttons[j]!.getBoundingClientRect();
            const overlapX =
              Math.min(rect.right, otherRect.right) - Math.max(rect.left, otherRect.left);
            const overlapY =
              Math.min(rect.bottom, otherRect.bottom) - Math.max(rect.top, otherRect.top);
            expect(
              Math.min(overlapX, overlapY),
              `${contextLabel}: buttons must not overlap`,
            ).toBeLessThanOrEqual(0);
          }
        }
      };

      // The phone New item button shares one row with the dequeue toggle, at opposite edges.
      const assertMobileNewItemBesideToggle = (header: HTMLElement, contextLabel: string) => {
        const toggle = header.querySelector<HTMLButtonElement>(
          'button[role="switch"][aria-label="Toggle automatic dequeue"]',
        )!;
        const newItem = header.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-queue-mobile-new-item"]',
        )!;
        const headerRect = header.getBoundingClientRect();
        const toggleRect = toggle.getBoundingClientRect();
        const newItemRect = newItem.getBoundingClientRect();
        const centerY = newItemRect.top + newItemRect.height / 2;
        expect(newItem.innerText.trim(), contextLabel).toBe("New item");
        expect(
          Math.abs(toggleRect.top + toggleRect.height / 2 - centerY),
          `${contextLabel}: New item must not wrap below the toggle`,
        ).toBeLessThanOrEqual(1);
        expect(Math.abs(newItemRect.height - 24), contextLabel).toBeLessThanOrEqual(0.5);
        expect(getComputedStyle(newItem).fontSize, contextLabel).toBe("11px");
        for (const control of [toggle, newItem]) {
          expect(control.scrollWidth, `${contextLabel}: label not clipped`).toBeLessThanOrEqual(
            control.clientWidth,
          );
        }
        // Select, when there is something to select, is in the row above, beside the search bar.
        const select = header.querySelector<HTMLElement>("#vibe-bulk-toggle-queue");
        const search = header.querySelector('[role="search"]')!.getBoundingClientRect();
        for (const first of [toggleRect, select?.getBoundingClientRect() ?? search]) {
          expect(Math.abs(first.left - headerRect.left - 12), contextLabel).toBeLessThanOrEqual(1);
        }
        expect(newItemRect.top, contextLabel).toBeGreaterThanOrEqual(search.bottom + 4);
        expect(
          Math.abs(headerRect.right - newItemRect.right - 12),
          contextLabel,
        ).toBeLessThanOrEqual(1);
        expect(
          document
            .elementFromPoint(newItemRect.left + newItemRect.width / 2, centerY)
            ?.closest("button"),
          contextLabel,
        ).toBe(newItem);
        expect(document.documentElement.scrollWidth, contextLabel).toBeLessThanOrEqual(
          window.innerWidth,
        );
      };

      try {
        for (const theme of ["light", "dark"] as const) {
          document.documentElement.classList.toggle("dark", theme === "dark");

          for (const isAuto of [true, false] as const) {
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({
                usesWorktrees: true,
                autoDequeue: isAuto,
                releaseApproval: isAuto ? "auto" : "manual",
                deployMode: isAuto ? "auto" : "manual",
              }),
            );

            for (const width of [768, 1280, 1600] as const) {
              await act(async () => page.viewport(width, 800));
              await render();

              const queueHeader = container.querySelector<HTMLElement>(
                '[data-slot="vibe-queue-column-header"]',
              )!;
              const doneHeader = container.querySelector<HTMLElement>(
                '[data-slot="vibe-done-column-header"]',
              )!;
              assertHeaderControlsClean(queueHeader, `${theme} desktop ${width}px queue ${isAuto}`);
              assertHeaderControlsClean(doneHeader, `${theme} desktop ${width}px done ${isAuto}`);
              expect(
                queueHeader
                  .querySelector('[data-testid="vibe-queue-mobile-new-item"]')!
                  .getBoundingClientRect().width,
              ).toBe(0);
              expect(
                queueHeader
                  .querySelector('button[aria-label="Add item to queue"]')!
                  .getBoundingClientRect().width,
              ).toBeGreaterThan(0);

              const queueToggle = queueHeader.querySelector<HTMLButtonElement>(
                'button[role="switch"][aria-label="Toggle automatic dequeue"]',
              )!;
              const mergeToggle = doneHeader.querySelector<HTMLButtonElement>(
                'button[role="switch"][aria-label="Toggle automatic merge"]',
              )!;
              const deployToggle = doneHeader.querySelector<HTMLButtonElement>(
                'button[role="switch"][aria-label="Toggle automatic deploy"]',
              )!;
              expect(queueToggle).not.toBeNull();
              expect(mergeToggle).not.toBeNull();
              expect(deployToggle).not.toBeNull();

              const queueRect = queueToggle.getBoundingClientRect();
              const mergeRect = mergeToggle.getBoundingClientRect();
              const deployRect = deployToggle.getBoundingClientRect();
              expect(Math.abs(queueRect.height - 20)).toBeLessThanOrEqual(0.5);
              expect(Math.abs(queueRect.height - mergeRect.height)).toBeLessThanOrEqual(0.5);
              expect(Math.abs(deployRect.height - mergeRect.height)).toBeLessThanOrEqual(0.5);

              const queueStyle = getComputedStyle(queueToggle);
              const mergeStyle = getComputedStyle(mergeToggle);
              const deployStyle = getComputedStyle(deployToggle);
              for (const style of [queueStyle, deployStyle]) {
                expect(style.backgroundColor).toBe(mergeStyle.backgroundColor);
                expect(style.borderTopColor).toBe(mergeStyle.borderTopColor);
                expect(style.color).toBe(mergeStyle.color);
                expect(style.borderRadius).toBe(mergeStyle.borderRadius);
                expect(style.columnGap).toBe(mergeStyle.columnGap);
              }

              const mergeIconRect = mergeToggle.querySelector("svg")!.getBoundingClientRect();
              for (const toggle of [queueToggle, deployToggle]) {
                const iconRect = toggle.querySelector("svg")!.getBoundingClientRect();
                expect(Math.abs(iconRect.width - 10)).toBeLessThanOrEqual(0.5);
                expect(Math.abs(iconRect.width - mergeIconRect.width)).toBeLessThanOrEqual(0.5);
                expect(Math.abs(iconRect.height - mergeIconRect.height)).toBeLessThanOrEqual(0.5);
              }
            }
          }

          // Keyboard activation (Enter / Space) on the Done Auto-deploy switch triggers updateBoard.
          if (theme === "dark") {
            fixture.updateBoard.mockClear();
            const deploySwitch = container.querySelector<HTMLButtonElement>(
              'button[role="switch"][aria-label="Toggle automatic deploy"]',
            )!;
            await act(async () => {
              deploySwitch.focus();
            });
            expect(document.activeElement).toBe(deploySwitch);
            const { userEvent } = await import("vite-plus/test/browser");
            await act(async () => {
              await userEvent.keyboard("{Space}");
            });
            expect(fixture.updateBoard).toHaveBeenCalledWith({
              environmentId: ENV_ID,
              input: { projectId: PROJECT_ID, deployMode: "auto" },
            });
          }

          // Narrow mobile viewports: verify Queue & Done tab headers plus consolidated three-dots menu Auto-dequeue switch & pill stay compact and non-overlapping (no duplicate in models drawer).
          for (const isAuto of [true, false] as const) {
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({
                usesWorktrees: true,
                autoDequeue: isAuto,
                releaseApproval: "manual",
                deployMode: "manual",
                items: [
                  { ...makeItem("queued-1", "queued"), title: "Tidy the release notes" },
                  { ...makeItem("queued-2", "queued"), title: "Speed up project search" },
                ],
              }),
            );
            for (const width of [767, 320, 390] as const) {
              await act(async () => page.viewport(width, 844));
              await render();

              await act(async () => page.getByRole("tab", { name: /^Queue/ }).click());
              const mobileQueueHeader = container.querySelector<HTMLElement>(
                '[data-slot="vibe-queue-column-header"]',
              )!;
              assertHeaderControlsClean(mobileQueueHeader, `${theme} mobile ${width}px queue`);
              assertMobileNewItemBesideToggle(
                mobileQueueHeader,
                `${theme} mobile ${width}px queue ${isAuto}`,
              );
              const mobileQueueSwitch = mobileQueueHeader.querySelector<HTMLButtonElement>(
                'button[role="switch"][aria-label="Toggle automatic dequeue"]',
              )!;
              expect(
                Math.abs(mobileQueueSwitch.getBoundingClientRect().height - 20),
              ).toBeLessThanOrEqual(0.5);

              await act(async () => page.getByRole("tab", { name: /^Staged/ }).click());
              const mobileDoneHeader = container.querySelector<HTMLElement>(
                '[data-slot="vibe-done-column-header"]',
              )!;
              expect(
                mobileQueueHeader
                  .querySelector('[data-testid="vibe-queue-mobile-new-item"]')!
                  .getBoundingClientRect().width,
              ).toBe(0);
              assertHeaderControlsClean(mobileDoneHeader, `${theme} mobile ${width}px done`);
              const mobileDeploySwitch = mobileDoneHeader.querySelector<HTMLButtonElement>(
                'button[role="switch"][aria-label="Toggle automatic deploy"]',
              )!;
              expect(
                Math.abs(mobileDeploySwitch.getBoundingClientRect().height - 20),
              ).toBeLessThanOrEqual(0.5);

              expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width + 1);
            }
          }

          const mobileMenuToggle = container.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          if (mobileMenuToggle.getAttribute("aria-expanded") !== "true") {
            await act(async () => {
              mobileMenuToggle.click();
            });
          }

          const mobileMenuAutoSwitch = document.querySelector<HTMLButtonElement>(
            '#vibe-board-mobile-menu button[role="switch"][aria-label="Toggle automatic dequeue"]',
          )!;
          expect(
            Math.abs(mobileMenuAutoSwitch.getBoundingClientRect().height - 28),
          ).toBeLessThanOrEqual(0.5);
          const mobileMenuAutoPill =
            mobileMenuAutoSwitch.querySelector<HTMLSpanElement>("span.rounded-full")!;
          expect(
            Math.abs(mobileMenuAutoPill.getBoundingClientRect().height - 20),
          ).toBeLessThanOrEqual(0.5);
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(391);
          await act(async () => {
            mobileMenuToggle.click();
          });
        }
      } finally {
        document.documentElement.classList.remove("no-transitions");
        document.documentElement.classList.toggle("dark", hadDarkClass);
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry keeps card footer pills, branch badges, and action buttons non-overlapping and clickable across narrow/wide desktop, mobile, and light/dark themes",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");

      const queuedItem: VibeItem = {
        ...makeItem("footer-queued", "queued"),
        title: "Tighten shader warmup queue",
        workerThreadId: "vibe-item:footer-queued" as ThreadId,
        branch: "vibe/tighten-shader-warmup-queue-1001",
      };
      const workingItem: VibeItem = {
        ...makeItem("footer-working", "working"),
        title: "Cut terrain shader fragment compile time",
        priority: "high",
        tags: ["Perf", "testing"],
        workerThreadId: "vibe-item:footer-working" as ThreadId,
        branch: "vibe/cut-terrain-shader-fragment-compile-2002",
      };
      const workingCompactItem: VibeItem = {
        ...makeItem("footer-working-compact", "working"),
        title: "Keep wide footer on one compact row",
        workerThreadId: "vibe-item:footer-working-compact" as ThreadId,
        branch: null,
      };
      const waitingMergeItem: VibeItem = {
        ...makeItem("footer-waiting-merge", "waiting-merge"),
        title: "Sync streaming LOD cache after merge",
        workerThreadId: "vibe-item:footer-waiting-merge" as ThreadId,
        advisorThreadId: "vibe-advisor:footer-waiting-merge" as ThreadId,
        branch: "vibe/sync-streaming-lod-cache-3003",
        mergeWait: {
          targetItemId: "footer-working" as VibeItemId,
          targetItemTitle: "Cut terrain shader fragment compile time",
          reason: "Needs shader refactor merged first",
          state: "waiting",
          resolution: null,
          requestedAt: "2026-12-10T10:00:00.000Z",
          readyAt: null,
        },
      };
      const reviewingItem: VibeItem = {
        ...makeItem("footer-reviewing", "reviewing"),
        title: "Verify narrow Kanban footer wrapping",
        workerThreadId: "vibe-item:footer-reviewing" as ThreadId,
        advisorThreadId: "vibe-advisor:footer-reviewing" as ThreadId,
        reviewRound: 3,
        branch: "vibe/verify-narrow-kanban-footer-4004",
        attachments: [
          {
            type: "image",
            id: "att-review-1",
            name: "footer.png",
            mimeType: "image/png",
            sizeBytes: 980,
          },
        ],
      };
      const needsYouItem: VibeItem = {
        ...makeItem("footer-needs-you", "needs-you"),
        title: "Confirm telemetry retention default",
        workerThreadId: "vibe-item:footer-needs-you" as ThreadId,
        advisorThreadId: "vibe-advisor:footer-needs-you" as ThreadId,
        reviewRound: 1,
        branch: "vibe/confirm-telemetry-retention-5005",
        attention: {
          kind: "owner-question",
          message: "Choose default retention window before continuing.",
          at: "2026-12-10T10:05:00.000Z",
        },
      };
      const doneItem: VibeItem = {
        ...makeItem("footer-done", "done"),
        title: "Compact workflow chat pills on cards",
        workerThreadId: "vibe-item:footer-done" as ThreadId,
        releaseThreadId: "vibe-release:footer-done" as ThreadId,
        reviewRound: 2,
        branch: "vibe/compact-workflow-chat-pills-6006",
        attachments: [
          {
            type: "image",
            id: "att-1",
            name: "before.png",
            mimeType: "image/png",
            sizeBytes: 1200,
          },
        ],
      };

      const reviewingReview: VibeReview = {
        reviewId: "rev-footer-reviewing" as VibeReview["reviewId"],
        itemId: reviewingItem.itemId,
        round: 2,
        reviewerThreadId: "vibe-review:footer-reviewing" as ThreadId,
        status: "running",
        targetGrade: "A",
        grades: [{ discipline: "UI", grade: "B+", findings: "Check narrow wrapping." }],
        summary: null,
        reviewedCommit: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        completedAt: null,
      };
      const needsYouReview: VibeReview = {
        reviewId: "rev-footer-needs-you" as VibeReview["reviewId"],
        itemId: needsYouItem.itemId,
        round: 1,
        reviewerThreadId: "vibe-review:footer-needs-you" as ThreadId,
        status: "failed",
        targetGrade: "A",
        grades: [{ discipline: "UX", grade: "C+", findings: "Needs owner answer." }],
        summary: null,
        reviewedCommit: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        completedAt: "2026-12-10T10:02:00.000Z",
      };
      const doneReview: VibeReview = {
        reviewId: "rev-footer-done" as VibeReview["reviewId"],
        itemId: doneItem.itemId,
        round: 2,
        reviewerThreadId: "vibe-review:footer-done" as ThreadId,
        status: "passed",
        targetGrade: "A",
        grades: [{ discipline: "UI", grade: "A+", findings: "Clean layout." }],
        summary: null,
        reviewedCommit: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        completedAt: "2026-12-10T10:04:00.000Z",
      };

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [
            queuedItem,
            workingItem,
            workingCompactItem,
            waitingMergeItem,
            reviewingItem,
            needsYouItem,
            doneItem,
          ],
          reviews: [reviewingReview, needsYouReview, doneReview],
        }),
      );

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const hadDarkClass = document.documentElement.classList.contains("dark");
      document.documentElement.classList.add("no-transitions");

      const assertCardFooterGeometry = (itemId: string, contextLabel: string) => {
        const focusButton = container.querySelector<HTMLButtonElement>(`#vibe-item-card-${itemId}`);
        expect(focusButton, `${contextLabel}: missing card ${itemId}`).not.toBeNull();
        const card = focusButton!.closest<HTMLElement>("div.group")!;
        card.scrollIntoView({ block: "center", inline: "center" });
        const cardRect = card.getBoundingClientRect();
        expect(cardRect.width, `${contextLabel}: card ${itemId} visible`).toBeGreaterThan(0);
        expect(
          card.scrollWidth,
          `${contextLabel}: card ${itemId} must not overflow horizontally`,
        ).toBeLessThanOrEqual(card.clientWidth + 1);

        const footer = card.querySelector<HTMLElement>('[data-slot="vibe-card-footer"]');
        expect(footer, `${contextLabel}: missing footer for ${itemId}`).not.toBeNull();

        // Collect every visible leaf pill/control inside the footer.
        const items: Array<{ readonly el: HTMLElement; readonly label: string }> = [];
        for (const el of footer!.querySelectorAll<HTMLElement>("a, button, span")) {
          // Skip inner spans nested inside an anchor, button, or pill span.
          if (el.tagName === "SPAN" && el.parentElement?.closest("a, button, span")) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const label =
            el.getAttribute("aria-label") ??
            el.getAttribute("title") ??
            el.textContent?.trim() ??
            el.tagName;
          items.push({ el, label });
        }
        expect(items.length, `${contextLabel}: footer items for ${itemId}`).toBeGreaterThan(0);

        for (let i = 0; i < items.length; i += 1) {
          const current = items[i]!;
          const rect = current.el.getBoundingClientRect();
          const style = getComputedStyle(current.el);
          const fontSize = Number.parseFloat(style.fontSize);
          const lineHeight = Number.parseFloat(style.lineHeight);
          const fontWeight = Number.parseInt(style.fontWeight, 10);
          const isInteractive = current.el.matches("a, button");
          const isMonoPill = !isInteractive && current.el.classList.contains("font-mono");

          expect(
            rect.left,
            `${contextLabel} ${itemId}: "${current.label}" inside card left`,
          ).toBeGreaterThanOrEqual(cardRect.left - 0.5);
          expect(
            rect.right,
            `${contextLabel} ${itemId}: "${current.label}" inside card right`,
          ).toBeLessThanOrEqual(cardRect.right + 0.5);
          expect(
            rect.bottom,
            `${contextLabel} ${itemId}: "${current.label}" inside card bottom`,
          ).toBeLessThanOrEqual(cardRect.bottom + 0.5);

          // Every footer pill/chip/button shares the unified 24px compact row height.
          expect(
            rect.height,
            `${contextLabel} ${itemId}: "${current.label}" matches unified 24px height (not 44px bloated or undersized)`,
          ).toBeGreaterThanOrEqual(23);
          expect(
            rect.height,
            `${contextLabel} ${itemId}: "${current.label}" matches unified 24px height`,
          ).toBeLessThanOrEqual(25);

          // Standardized compact typography scale (never leaks Button's 14px sm:text-sm).
          const expectedFontSize = isMonoPill ? 10 : 11;
          expect(
            Math.abs(fontSize - expectedFontSize),
            `${contextLabel} ${itemId}: "${current.label}" font-size ${style.fontSize} matches ${expectedFontSize}px`,
          ).toBeLessThanOrEqual(0.1);
          expect(
            Math.abs(lineHeight - expectedFontSize),
            `${contextLabel} ${itemId}: "${current.label}" line-height ${style.lineHeight} matches leading-none`,
          ).toBeLessThanOrEqual(0.25);
          expect(
            fontWeight,
            `${contextLabel} ${itemId}: "${current.label}" follows interactive(500) vs metadata(400) weight hierarchy`,
          ).toBe(isInteractive ? 500 : 400);

          if (isInteractive) {
            // Verify every SVG icon inside the link/button fits inside its box.
            for (const icon of current.el.querySelectorAll<SVGElement>("svg")) {
              const iconRect = icon.getBoundingClientRect();
              expect(
                iconRect.right,
                `${contextLabel} ${itemId}: icon inside "${current.label}"`,
              ).toBeLessThanOrEqual(rect.right + 0.5);
            }

            // Verify center point is unobstructed and clickable.
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            if (cx >= 0 && cx <= window.innerWidth && cy >= 0 && cy <= window.innerHeight) {
              const hit = document.elementFromPoint(cx, cy);
              expect(
                hit !== null && current.el.contains(hit),
                `${contextLabel} ${itemId}: "${current.label}" unobstructed at center (hit ${hit?.outerHTML.slice(0, 80)})`,
              ).toBe(true);
            }
          }

          for (let j = i + 1; j < items.length; j += 1) {
            const other = items[j]!;
            const otherRect = other.el.getBoundingClientRect();
            const overlapX =
              Math.min(rect.right, otherRect.right) - Math.max(rect.left, otherRect.left);
            const overlapY =
              Math.min(rect.bottom, otherRect.bottom) - Math.max(rect.top, otherRect.top);
            expect(
              Math.min(overlapX, overlapY),
              `${contextLabel} ${itemId}: "${current.label}" overlaps "${other.label}"`,
            ).toBeLessThanOrEqual(0);
            // Enforce positive spacing on whichever axis separates the two controls (no crowding).
            const gapX = Math.max(
              0,
              Math.max(rect.left, otherRect.left) - Math.min(rect.right, otherRect.right),
            );
            const gapY = Math.max(
              0,
              Math.max(rect.top, otherRect.top) - Math.min(rect.bottom, otherRect.bottom),
            );
            expect(
              Math.max(gapX, gapY),
              `${contextLabel} ${itemId}: "${current.label}" crowds "${other.label}"`,
            ).toBeGreaterThanOrEqual(3);

            // Siblings on the same wrapped row share exact top/bottom vertical alignment.
            if (Math.abs(rect.top - otherRect.top) < 12) {
              expect(
                Math.abs(rect.top - otherRect.top),
                `${contextLabel} ${itemId}: "${current.label}" top-aligns with "${other.label}"`,
              ).toBeLessThanOrEqual(1);
              expect(
                Math.abs(rect.bottom - otherRect.bottom),
                `${contextLabel} ${itemId}: "${current.label}" bottom-aligns with "${other.label}"`,
              ).toBeLessThanOrEqual(1);
            }
          }
        }
      };

      try {
        const allItemIds = [
          queuedItem.itemId,
          workingItem.itemId,
          workingCompactItem.itemId,
          waitingMergeItem.itemId,
          reviewingItem.itemId,
          needsYouItem.itemId,
          doneItem.itemId,
        ];

        for (const theme of ["light", "dark"] as const) {
          document.documentElement.classList.toggle("dark", theme === "dark");

          // Narrow and wide desktop widths (columns hit min-w-[15rem] at 768/1024/1160 and expand at 1600)
          for (const width of [768, 1024, 1160, 1600] as const) {
            await act(async () => page.viewport(width, 900));
            await render();
            for (const itemId of allItemIds) {
              assertCardFooterGeometry(itemId, `${theme} desktop ${width}px`);
            }
          }

          // At wide desktop width (1600px across 5 lanes), a compact footer wraps to at most 2 cleanly aligned rows.
          const compactFooter = container
            .querySelector<HTMLButtonElement>(`#vibe-item-card-${workingCompactItem.itemId}`)!
            .closest<HTMLElement>("div.group")!
            .querySelector<HTMLElement>('[data-slot="vibe-card-footer"]')!;
          const compactSteerRect = compactFooter
            .querySelector<HTMLButtonElement>('button[aria-label^="Steer "]')!
            .getBoundingClientRect();
          const compactStopRect = compactFooter
            .querySelector<HTMLButtonElement>('button[aria-label^="Stop "]')!
            .getBoundingClientRect();
          expect(
            Math.abs(compactSteerRect.top - compactStopRect.top),
            `${theme} desktop 1600px compact footer actions share one aligned row`,
          ).toBeLessThanOrEqual(1);
          expect(
            compactFooter.getBoundingClientRect().height,
            `${theme} desktop 1600px compact footer stays within 2 compact rows`,
          ).toBeLessThanOrEqual(70);

          // Narrow mobile widths across every lane tab
          const mobileLaneMap = [
            { tab: /^Queue/, ids: [queuedItem.itemId] },
            { tab: /^Needs you/, ids: [needsYouItem.itemId] },
            {
              tab: /^In progress/,
              ids: [workingItem.itemId, workingCompactItem.itemId, waitingMergeItem.itemId],
            },
            { tab: /^In review/, ids: [reviewingItem.itemId] },
            { tab: /^Staged/, ids: [doneItem.itemId] },
          ] as const;

          for (const width of [320, 375] as const) {
            await act(async () => page.viewport(width, 812));
            await render();
            for (const lane of mobileLaneMap) {
              await act(async () => page.getByRole("tab", { name: lane.tab }).click());
              for (const itemId of lane.ids) {
                assertCardFooterGeometry(itemId, `${theme} mobile ${width}px`);
              }
            }
            expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width + 1);
          }
        }
      } finally {
        document.documentElement.classList.remove("no-transitions");
        document.documentElement.classList.toggle("dark", hadDarkClass);
        await unmount();
        container.remove();
      }
    },
  );

  it("supports board-level Steer action, active Steering status, clickable steering chat link, Stop, and clean reset across desktop and mobile", async () => {
    const steerThreadId = `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:steer-42` as ThreadId;
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({ items: [{ ...makeItem("tagged", "queued"), tags: ["ui" as VibeTag] }] }),
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);

    try {
      await render();
      // Desktop: click Steer button, submit prompt
      const steerBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-steer-button"]',
      );
      expect(steerBtn).not.toBeNull();
      expect(steerBtn!.textContent).toContain("Steer");
      await act(async () => steerBtn!.click());

      const textarea = document.querySelector<HTMLTextAreaElement>(
        '[data-slot="dialog-popup"] textarea',
      )!;
      expect(textarea).not.toBeNull();
      expect(
        document.querySelector('[data-testid="vibe-board-steer-dialog-chat-link"]'),
      ).toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          textarea,
          "Clean up unneeded / outdated tickets",
        );
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const submitBtn = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-popup"] button'),
      ).find((btn) => btn.type === "submit")!;
      await act(async () => submitBtn.click());

      expect(fixture.steerBoard).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          prompt: "Clean up unneeded / outdated tickets",
        },
      });

      // Server snapshot pushes active Steering state -> Steering status & clickable chat link appear
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [{ ...makeItem("tagged", "queued"), tags: ["ui" as VibeTag] }],
          steering: {
            active: true,
            threadId: steerThreadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Clean up unneeded / outdated tickets",
          },
        }),
      );
      await render();

      const statusBadge = container.querySelector<HTMLElement>(
        '[data-testid="vibe-board-steering-status"]',
      );
      expect(statusBadge?.textContent).toBe("Steering");
      expect(statusBadge?.getAttribute("role")).toBe("status");
      expect(container.querySelector('[data-testid="vibe-board-steer-button"]')).toBeNull();
      const filter = container.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-filter-toggle"]',
      )!;
      await act(async () => filter.click());
      expect(filter.getAttribute("aria-expanded")).toBe("true");
      await act(async () => filter.click());
      const activeChatLink = container.querySelector<HTMLAnchorElement>(
        '[data-testid="vibe-board-steering-chat-link"]',
      );
      expect(activeChatLink).not.toBeNull();
      expect(activeChatLink!.getAttribute("data-to")).toBe("/$environmentId/$threadId");
      expect(JSON.parse(activeChatLink!.getAttribute("data-params")!)).toMatchObject({
        environmentId: ENV_ID,
        threadId: steerThreadId,
      });

      // Clicking Stop asks for confirmation before interrupting the steering thread
      const stopBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop board steering"]',
      )!;
      await act(async () => stopBtn.click());
      expect(fixture.interruptTurn).not.toHaveBeenCalled();

      const confirmDialog = document.querySelector<HTMLElement>(
        '[data-testid="vibe-board-steering-stop-confirm-dialog"]',
      );
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog!.textContent).toContain("Are you sure you want to stop");

      // Choosing Cancel dismisses confirmation without interrupting steering
      const cancelStopBtn = Array.from(
        confirmDialog!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Cancel")!;
      await act(async () => cancelStopBtn.click());
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]'),
        ).toBeNull(),
      );
      expect(fixture.interruptTurn).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="vibe-board-steering-strip"]')).not.toBeNull();

      // If steering becomes inactive while the confirmation is open, it clears and does not reopen on reactivation
      await act(async () => stopBtn.click());
      expect(
        document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]'),
      ).not.toBeNull();
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [{ ...makeItem("tagged", "queued"), tags: ["ui" as VibeTag] }],
          steering: {
            active: false,
            threadId: steerThreadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Clean up unneeded / outdated tickets",
          },
        }),
      );
      await render();
      expect(
        document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]'),
      ).toBeNull();

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [{ ...makeItem("tagged", "queued"), tags: ["ui" as VibeTag] }],
          steering: {
            active: true,
            threadId: steerThreadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Clean up unneeded / outdated tickets",
          },
        }),
      );
      await render();
      expect(
        document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]'),
      ).toBeNull();

      // Re-opening and confirming interrupts the steering thread once
      const reactivatedStopBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop board steering"]',
      )!;
      await act(async () => reactivatedStopBtn.click());
      const reopenedConfirmDialog = document.querySelector<HTMLElement>(
        '[data-testid="vibe-board-steering-stop-confirm-dialog"]',
      )!;
      const confirmStopBtn = Array.from(
        reopenedConfirmDialog.querySelectorAll<HTMLButtonElement>("button"),
      ).find((btn) => btn.textContent?.trim() === "Stop steering")!;
      await act(async () => confirmStopBtn.click());
      expect(fixture.interruptTurn).toHaveBeenCalledTimes(1);
      expect(fixture.interruptTurn).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { threadId: steerThreadId },
      });

      // After stopping, only the Steer dialog links to the previous chat.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [{ ...makeItem("tagged", "queued"), tags: ["ui" as VibeTag] }],
          steering: {
            active: false,
            threadId: steerThreadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Clean up unneeded / outdated tickets",
          },
        }),
      );
      await render();

      expect(container.querySelector('[data-testid="vibe-board-steering-status"]')).toBeNull();
      expect(container.querySelector('[data-testid="vibe-board-steering-strip"]')).toBeNull();
      expect(container.querySelector('[data-testid="vibe-board-steering-chat-link"]')).toBeNull();
      const restored = container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="vibe-board-steer-button"]',
      );
      expect(restored).toHaveLength(1);
      await act(async () => restored[0]!.click());
      expect(document.querySelector('[data-slot="dialog-popup"] textarea')).not.toBeNull();
      const followUpLink = document.querySelector<HTMLAnchorElement>(
        '[data-testid="vibe-board-steer-dialog-chat-link"]',
      );
      expect(followUpLink).not.toBeNull();
      expect(followUpLink!.getAttribute("data-to")).toBe("/$environmentId/$threadId");
      expect(JSON.parse(followUpLink!.getAttribute("data-params")!)).toMatchObject({
        environmentId: ENV_ID,
        threadId: steerThreadId,
      });
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser).each([
    { width: 320, theme: "light" },
    { width: 375, theme: "dark" },
    { width: 430, theme: "light" },
  ] as const)(
    "puts the phone board back in place and in use after every kind of Steer closes the keyboard at $width px",
    async ({ width, theme }) => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const { restorePageAfterKeyboard } = await import("../../lib/restorePageAfterKeyboard");
      const height = 812;
      const keyboardHeight = 300;
      const drift = 267;
      const html = document.documentElement;
      const wasDark = html.classList.contains("dark");
      const noTransitions = html.classList.contains("no-transitions");
      const visualViewport = window.visualViewport!;
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(pointer: coarse)"
          ? ({ matches: true, media: query } as MediaQueryList)
          : matchMedia(query),
      );
      const viewportHeight = vi.spyOn(visualViewport, "height", "get").mockReturnValue(height);

      const startedAt = new Date(fixture.nowMs).toISOString();
      fixture.projectThreads = [
        {
          id: `${VIBE_INTAKE_THREAD_ID_PREFIX}${PROJECT_ID}`,
          title: "Auto: Sort the sidebar",
          createdAt: startedAt,
          archivedAt: null,
          session: { status: "running", activeTurnId: "turn-1" },
          latestTurn: { state: "running", startedAt, completedAt: null },
          pendingWork: null,
          backgroundTasks: null,
          latestToolSummary: null,
        },
      ];
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          status: "running",
          items: Array.from({ length: 12 }, (_, index) => ({
            ...makeItem(`${index}`, "queued"),
            position: index,
          })),
        }),
      );
      const container = document.createElement("div");
      container.id = "root";
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const dispose = restorePageAfterKeyboard(window);

      const frame = () =>
        act(async () => {
          await new Promise(requestAnimationFrame);
        });
      const setKeyboard = async (open: boolean) => {
        viewportHeight.mockReturnValue(open ? height - keyboardHeight : height);
        visualViewport.dispatchEvent(new Event("resize"));
        await frame();
        await frame();
      };
      const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
      const fields = {
        board: '[data-slot="dialog-popup"] textarea',
        item: 'textarea[aria-label="Steering instruction for Item 1"]',
        intake: 'textarea[aria-label="Steering instruction for Sort the sidebar"]',
      };
      const open = {
        board: async () => {
          await act(async () => button('[data-testid="vibe-board-mobile-menu-toggle"]').click());
          await act(async () => button('[data-testid="vibe-board-mobile-steer-button"]').click());
          await vi.waitFor(() => expect(container.inert).toBe(true));
          await frame();
          expect(document.activeElement?.matches("textarea")).toBe(false);
        },
        item: () => act(async () => button('button[aria-label="Steer Item 1"]').click()),
        intake: () => act(async () => button('button[aria-label^="Steer Auto-route"]').click()),
      };

      try {
        await page.viewport(width, height);
        html.classList.toggle("dark", theme === "dark");
        html.classList.add("no-transitions");
        // Room for the page to move, as iOS makes when its keyboard opens.
        html.style.minHeight = `${height + keyboardHeight}px`;
        await render();
        await act(async () => page.getByRole("tab", { name: /^Queue/ }).click());

        for (const kind of ["board", "item", "intake"] as const) {
          for (const finish of ["cancel", "submit"] as const) {
            await open[kind]();
            const field = document.querySelector<HTMLTextAreaElement>(fields[kind])!;
            await act(async () => field.focus({ preventScroll: true }));
            window.scrollTo(0, drift);
            await setKeyboard(true);
            expect(window.scrollY).toBe(drift);
            await act(async () => {
              Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
                field,
                "Put the phone fixes first",
              );
              field.dispatchEvent(new Event("input", { bubbles: true }));
            });
            const form = field.closest("form")!;
            await act(async () =>
              [...form.querySelectorAll("button")]
                .find((candidate) =>
                  finish === "submit"
                    ? candidate.type === "submit"
                    : candidate.textContent?.trim() === "Cancel",
                )!
                .click(),
            );
            await vi.waitFor(() => expect(document.querySelector(fields[kind])).toBeNull());
            expect(window.scrollY).toBe(drift);
            await setKeyboard(false);

            const label = `${kind} ${finish}`;
            expect(window.scrollY, label).toBe(0);
            expect(container.getBoundingClientRect().top, label).toBe(0);
            expect(container.getBoundingClientRect().bottom, label).toBe(height);
            const menu = button('[data-testid="vibe-board-mobile-menu-toggle"]');
            const menuBox = menu.getBoundingClientRect();
            expect(menuBox.top, label).toBeGreaterThanOrEqual(0);
            expect(menuBox.bottom, label).toBeLessThan(80);
            // Nothing invisible is left over the board, and focus is on a control, not in a field.
            expect(
              menu.contains(
                document.elementFromPoint(
                  menuBox.left + menuBox.width / 2,
                  menuBox.top + menuBox.height / 2,
                ),
              ),
              label,
            ).toBe(true);
            expect(container.inert, label).toBe(false);
            expect(container.hasAttribute("aria-hidden"), label).toBe(false);
            expect(document.activeElement?.tagName, label).toBe("BUTTON");
            const list = [
              ...container.querySelectorAll<HTMLElement>(
                `${boardScrollportSelector}, ${boardScrollportSelector} *`,
              ),
            ].find(
              (el) =>
                el.scrollHeight > el.clientHeight + 100 &&
                /auto|scroll/.test(getComputedStyle(el).overflowY),
            )!;
            list.scrollTop = 80;
            expect(list.scrollTop, label).toBe(80);
            list.scrollTop = 0;
          }
        }
      } finally {
        dispose();
        await unmount();
        container.remove();
        html.style.minHeight = "";
        html.classList.toggle("dark", wasDark);
        html.classList.toggle("no-transitions", noTransitions);
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "renders board-level Steer controls and active Steering strip cleanly across desktop and narrow 375px mobile in light and dark themes",
    async () => {
      const { page, userEvent } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const steerThreadId = `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:steer-geo` as ThreadId;
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          items: [{ ...makeItem("tagged", "queued"), tags: ["ui" as VibeTag] }],
          steering: {
            active: true,
            threadId: steerThreadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Clean up unneeded / outdated tickets",
          },
        }),
      );
      const container = document.createElement("div");
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      const hadDarkClass = document.documentElement.classList.contains("dark");
      const html = document.documentElement;
      const noTransitions = html.classList.contains("no-transitions");
      html.classList.add("no-transitions");
      try {
        for (const theme of ["light", "dark"] as const) {
          document.documentElement.classList.toggle("dark", theme === "dark");

          const activeSnapshot = fixture.boardResult;
          fixture.boardResult = AsyncResult.success(
            makeSnapshot({ items: [makeItem("tagged", "queued")] }),
          );
          await act(async () => page.viewport(1280, 800));
          await render();
          const boardSteer = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Steer Vibe board"]',
          )!;
          const cardSteer = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Steer Item tagged"]',
          )!;
          for (const button of [boardSteer, cardSteer]) {
            expect(
              button.querySelectorAll('svg[data-vibe-action-icon="steer"][aria-hidden="true"]'),
            ).toHaveLength(1);
            expect(button.getBoundingClientRect().height).toBeLessThanOrEqual(28);
          }
          if (import.meta.env.VITE_CAPTURE_STEER === "after")
            await page.screenshot({
              path: `../../../../../.solla-cache/icons/after-desktop-${theme}.png`,
            });
          await act(async () => boardSteer.focus());
          await act(async () => userEvent.keyboard("{Enter}"));
          const dialog = document.querySelector('[data-slot="dialog-popup"]')!;
          expect(dialog.querySelectorAll('svg[data-vibe-action-icon="steer"]')).toHaveLength(2);
          expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(
            true,
          );
          await act(async () => userEvent.keyboard("{Escape}"));
          await vi.waitFor(() =>
            expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull(),
          );
          fixture.boardResult = AsyncResult.success(
            makeSnapshot({
              items: [makeItem("tagged", "queued")],
              steering: {
                active: false,
                threadId: steerThreadId,
                startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
                promptSummary: "Previous request",
              },
            }),
          );
          await render();
          for (const mobile of [false, true]) {
            await act(async () => page.viewport(mobile ? 375 : 1280, 800));
            await render();
            if (mobile) {
              const menu = container.querySelector<HTMLButtonElement>(
                '[data-testid="vibe-board-mobile-menu-toggle"]',
              )!;
              await act(async () => menu.click());
            }
            const trigger = document.querySelector<HTMLButtonElement>(
              mobile
                ? '[data-testid="vibe-board-mobile-steer-button"]'
                : '[data-testid="vibe-board-steer-button"]',
            )!;
            expect(
              document.querySelector('[data-testid="vibe-board-steering-chat-link"]'),
            ).toBeNull();
            await act(async () => trigger.focus());
            if (import.meta.env.VITE_CAPTURE_STEER === "idle")
              await page.screenshot({
                path: `../../../../../.solla-cache/steer/${theme}-${mobile ? "mobile" : "desktop"}.png`,
              });
            await act(async () => userEvent.keyboard("{Enter}"));
            const link = document.querySelector<HTMLAnchorElement>(
              '[data-testid="vibe-board-steer-dialog-chat-link"]',
            )!;
            expect(JSON.parse(link.getAttribute("data-params")!)).toMatchObject({
              environmentId: ENV_ID,
              threadId: steerThreadId,
            });
            for (let i = 0; i < 10 && document.activeElement !== link; i++)
              await act(async () => userEvent.tab());
            expect(document.activeElement).toBe(link);
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() =>
              expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull(),
            );
          }
          fixture.boardResult = activeSnapshot;
          // Desktop (1280px)
          await act(async () => page.viewport(1280, 800));
          await render();
          const desktopSteerBtn = container.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-steer-button"]',
          )!;
          const desktopStrip = container.querySelector<HTMLElement>(
            '[data-testid="vibe-board-steering-strip"]',
          )!;
          const desktopLink = container.querySelector<HTMLAnchorElement>(
            '[data-testid="vibe-board-steering-chat-link"]',
          )!;
          const desktopStopBtn = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Stop board steering"]',
          )!;
          expect(desktopSteerBtn).toBeNull();
          const tools = container.querySelector<HTMLElement>(
            '[data-slot="vibe-board-summary-tools"]',
          )!;
          const filter = tools.querySelector<HTMLElement>(
            '[data-testid="vibe-board-filter-toggle"]',
          )!;
          expect(filter.getBoundingClientRect().width).toBeGreaterThan(0);
          expect(tools.clientWidth).toBeLessThanOrEqual(filter.offsetWidth + 1);
          expect(desktopLink.getBoundingClientRect().height).toBeLessThanOrEqual(28);
          expect(desktopStopBtn.getBoundingClientRect().height).toBeLessThanOrEqual(28);
          expect(desktopStrip.scrollWidth).toBeLessThanOrEqual(desktopStrip.clientWidth + 1);

          // Desktop Stop opens confirmation dialog with safe initial focus on Cancel and restores focus on Escape
          await act(async () => desktopStopBtn.focus());
          await act(async () => userEvent.keyboard("{Enter}"));
          const desktopConfirmDialog = document.querySelector<HTMLElement>(
            '[data-testid="vibe-board-steering-stop-confirm-dialog"]',
          )!;
          expect(desktopConfirmDialog).not.toBeNull();
          expect(desktopConfirmDialog.getAttribute("role")).toBe("alertdialog");
          expect(desktopConfirmDialog.textContent).toContain("Are you sure you want to stop");
          const desktopConfirmRect = desktopConfirmDialog.getBoundingClientRect();
          expect(desktopConfirmRect.left).toBeGreaterThanOrEqual(0);
          expect(desktopConfirmRect.right).toBeLessThanOrEqual(1281);
          const desktopCancelBtn = Array.from(
            desktopConfirmDialog.querySelectorAll<HTMLButtonElement>("button"),
          ).find((btn) => btn.textContent?.trim() === "Cancel")!;
          expect(document.activeElement).toBe(desktopCancelBtn);
          expect(fixture.interruptTurn).not.toHaveBeenCalled();
          await act(async () => userEvent.keyboard("{Escape}"));
          await vi.waitFor(() =>
            expect(
              document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]'),
            ).toBeNull(),
          );
          expect(document.activeElement).toBe(desktopStopBtn);

          // Narrow mobile (375px)
          await act(async () => page.viewport(375, 812));
          await render();
          const mobileStrip = container.querySelector<HTMLElement>(
            '[data-testid="vibe-board-steering-strip"]',
          )!;
          const mobileStatus = container.querySelector<HTMLElement>(
            '[data-testid="vibe-board-steering-status"]',
          )!;
          const mobileLink = container.querySelector<HTMLAnchorElement>(
            '[data-testid="vibe-board-steering-chat-link"]',
          )!;
          const mobileStopBtn = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Stop board steering"]',
          )!;
          expect(mobileStatus.textContent).toBe("Steering");
          expect(mobileStatus.getBoundingClientRect().height).toBeLessThanOrEqual(26);
          expect(mobileLink.getBoundingClientRect().height).toBeLessThanOrEqual(28);
          expect(mobileStopBtn.getBoundingClientRect().height).toBeLessThanOrEqual(28);
          expect(mobileStrip.scrollWidth).toBeLessThanOrEqual(mobileStrip.clientWidth + 1);
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(376);

          // Narrow mobile Stop opens confirmation sheet cleanly within 375px viewport and Cancel restores focus
          await act(async () => mobileStopBtn.click());
          const mobileConfirmDialog = document.querySelector<HTMLElement>(
            '[data-testid="vibe-board-steering-stop-confirm-dialog"]',
          )!;
          expect(mobileConfirmDialog).not.toBeNull();
          const mobileConfirmRect = mobileConfirmDialog.getBoundingClientRect();
          expect(mobileConfirmRect.left).toBeGreaterThanOrEqual(-1);
          expect(mobileConfirmRect.right).toBeLessThanOrEqual(376);
          expect(mobileConfirmDialog.scrollWidth).toBeLessThanOrEqual(
            mobileConfirmDialog.clientWidth + 1,
          );
          const mobileCancelBtn = Array.from(
            mobileConfirmDialog.querySelectorAll<HTMLButtonElement>("button"),
          ).find((btn) => btn.textContent?.trim() === "Cancel")!;
          await act(async () => mobileCancelBtn.click());
          await vi.waitFor(() =>
            expect(
              document.querySelector('[data-testid="vibe-board-steering-stop-confirm-dialog"]'),
            ).toBeNull(),
          );
          expect(fixture.interruptTurn).not.toHaveBeenCalled();
          expect(document.activeElement).toBe(mobileStopBtn);

          // Open consolidated three-dots menu on mobile -> Steer row stays compact (<= 34px tall)
          const menuBtn = container.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          if (menuBtn.getAttribute("aria-expanded") !== "true") {
            await act(async () => menuBtn.click());
          }
          const mobileSteerBtn = document.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-steer-button"]',
          )!;
          expect(mobileSteerBtn).not.toBeNull();
          expect(mobileSteerBtn.getBoundingClientRect().height).toBeLessThanOrEqual(34);
          expect(
            mobileSteerBtn.querySelectorAll('svg[data-vibe-action-icon="steer"]'),
          ).toHaveLength(1);
          if (import.meta.env.VITE_CAPTURE_STEER === "after")
            await page.screenshot({
              path: `../../../../../.solla-cache/icons/after-mobile-${theme}.png`,
            });
          await act(async () => menuBtn.click());
        }
      } finally {
        html.classList.toggle("no-transitions", noTransitions);
        html.classList.toggle("dark", hadDarkClass);
        await unmount();
        container.remove();
      }
    },
  );

  it("renders status light popover across Idle, Running, Pausing, Paused, and Deploying states without duplicating controls across mobile menu, settings drawer, and desktop bars", async () => {
    const workingItem = makeItem("work-status", "working");
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    try {
      const states = [
        {
          snapshot: makeSnapshot({ status: "running", items: [] }),
          kind: "idle",
          draining: null,
          label: "Idle",
          hasDeployAction: false,
        },
        {
          snapshot: makeSnapshot({ status: "running", items: [workingItem] }),
          kind: "running",
          draining: null,
          label: "Running",
          hasDeployAction: false,
        },
        {
          snapshot: makeSnapshot({ status: "paused", items: [workingItem] }),
          kind: "paused",
          draining: "true",
          label: "Pausing",
          hasDeployAction: false,
        },
        {
          snapshot: makeSnapshot({ status: "paused", items: [] }),
          kind: "paused",
          draining: null,
          label: "Paused",
          hasDeployAction: false,
        },
        {
          snapshot: { ...makeSnapshot({ status: "running", items: [] }), activeDeployCount: 1 },
          kind: "deploying",
          draining: null,
          label: "Deploying",
          hasDeployAction: true,
        },
      ] as const;

      for (const entry of states) {
        fixture.boardResult = AsyncResult.success(entry.snapshot);
        await render();
        const light = container.querySelector<HTMLButtonElement>(
          '[data-testid="vibe-board-status-light"]',
        )!;
        expect(light.getAttribute("data-status-kind")).toBe(entry.kind);
        expect(light.getAttribute("data-draining")).toBe(entry.draining);

        await act(async () => light.click());
        const popover = document.querySelector<HTMLElement>(
          '[data-testid="vibe-board-status-popover"]',
        )!;
        expect(popover).not.toBeNull();
        expect(popover.textContent).toContain(entry.label);
        expect(popover.textContent).toContain("Target A");
        expect(popover.textContent).toContain("Queue: Auto");
        // No duplicate Pause/Resume controls inside the status popover.
        expect(popover.querySelector('button[aria-label="Pause Vibe board"]')).toBeNull();
        expect(popover.querySelector('button[aria-label="Resume Vibe board"]')).toBeNull();
        expect(popover.textContent?.includes("Open deployments")).toBe(entry.hasDeployAction);
        await act(async () => light.click());
      }

      // Desktop consolidation: Concurrent agents and Target grade live once in summary bar (not duplicated in header or models drawer), retired Auto-tag stays absent, and workspace mode badge lives once in the models drawer.
      const header = container.querySelector<HTMLElement>("header")!;
      const summaryBar = container.querySelector<HTMLElement>(
        '[data-slot="vibe-board-summary-bar"]',
      )!;
      expect(header.querySelector('[aria-label="Concurrent agents"]')).toBeNull();
      expect(header.querySelector('[aria-label="Target grade"]')).toBeNull();
      expect(header.querySelector('button[aria-label="Auto-tag untagged items"]')).toBeNull();
      expect(header.querySelector('[data-slot="vibe-workspace-mode-badge"]')).toBeNull();
      expect(summaryBar.querySelector('[data-slot="vibe-workspace-mode-badge"]')).toBeNull();
      expect(summaryBar.querySelectorAll('[aria-label="Concurrent agents"]')).toHaveLength(1);
      expect(summaryBar.querySelectorAll('[aria-label="Target grade"]')).toHaveLength(1);
      expect(
        header.querySelectorAll('[data-testid="vibe-board-desktop-release-button"]'),
      ).toHaveLength(1);
      expect(
        header
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-mobile-menu-toggle"]')
          ?.getAttribute("aria-label"),
      ).toContain("deploying");

      await act(async () =>
        summaryBar
          .querySelector<HTMLButtonElement>('[data-testid="vibe-board-models-toggle"]')!
          .click(),
      );
      const settingsDrawer = container.querySelector<HTMLElement>("#vibe-board-model-settings")!;
      expect(settingsDrawer.querySelector('[aria-label="Concurrent agents"]')).toBeNull();
      expect(settingsDrawer.querySelector('[aria-label="Target grade"]')).toBeNull();
      expect(
        settingsDrawer.querySelector('button[aria-label="Auto-tag untagged items"]'),
      ).toBeNull();
      expect(settingsDrawer.querySelector('button[role="switch"]')).toBeNull();
      expect(
        settingsDrawer.querySelectorAll('[data-slot="vibe-workspace-mode-badge"]'),
      ).toHaveLength(1);
      expect(
        settingsDrawer.querySelector('[data-slot="vibe-workspace-mode-badge"]')?.textContent,
      ).toContain("Shared folder");

      // Switching to a Worktrees board renders Worktrees once in the models drawer and never in header/summary bar.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({ status: "running", usesWorktrees: true, items: [] }),
      );
      await render();
      expect(header.querySelector('[data-slot="vibe-workspace-mode-badge"]')).toBeNull();
      expect(summaryBar.querySelector('[data-slot="vibe-workspace-mode-badge"]')).toBeNull();
      expect(
        settingsDrawer.querySelectorAll('[data-slot="vibe-workspace-mode-badge"]'),
      ).toHaveLength(1);
      expect(
        settingsDrawer.querySelector('[data-slot="vibe-workspace-mode-badge"]')?.textContent,
      ).toContain("Worktrees");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("omits the redundant blue dot on the mobile overflow button when the status light is shown while preserving distinct menu badges", async () => {
    const steerThreadId = `${VIBE_STEER_THREAD_ID_PREFIX}${PROJECT_ID}:steer-dot` as ThreadId;
    const container = document.createElement("div");
    document.body.append(container);
    const { render, unmount } = renderBoard(container);

    try {
      // Deploying + active steering: status light already shows blue deploying indicator and surfaces steering,
      // so the adjacent overflow button must not render a duplicate blue dot.
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({
          status: "running",
          items: [{ ...makeItem("tagged-1", "queued"), tags: ["ui"] }],
          steering: {
            active: true,
            threadId: steerThreadId,
            startedAt: "2026-12-15T10:00:00.000Z" as IsoDateTime,
            promptSummary: "Audit board status",
          },
        }),
        activeDeployCount: 1,
      });
      await render();

      const header = container.querySelector<HTMLElement>("header")!;
      const statusLight = header.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-status-light"]',
      )!;
      const mobileMenuToggle = header.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-board-mobile-menu-toggle"]',
      )!;
      expect(statusLight).not.toBeNull();
      expect(statusLight.getAttribute("data-status-kind")).toBe("deploying");
      expect(header.querySelector('[data-testid="vibe-board-mobile-menu-indicator"]')).toBeNull();

      // Overflow menu actions stay intact.
      await act(async () => mobileMenuToggle.click());
      const menu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
      expect(menu).not.toBeNull();
      expect(menu.querySelector('[data-testid="vibe-board-mobile-steer-button"]')).not.toBeNull();
      await act(async () => mobileMenuToggle.click());

      // Ready-to-release items (distinct menu-only state) show the emerald dot on the overflow button.
      const readyBase = makeSnapshot({ status: "running", usesWorktrees: true, items: [] });
      fixture.boardResult = AsyncResult.success({
        ...readyBase,
        repositoryRoot: "/Users/me/acme",
        items: [
          {
            ...makeItem("ready-1", "ready-to-release"),
            repositoryRoot: "/Users/me/acme",
          },
        ],
      });
      await render();
      const readyIndicator = header.querySelector<HTMLElement>(
        '[data-testid="vibe-board-mobile-menu-indicator"]',
      );
      expect(readyIndicator).not.toBeNull();
      expect(readyIndicator?.className).toContain("bg-emerald-600");

      // Failed deploy (distinct error state) renders the rose dot on the overflow button.
      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ status: "running", items: [] }),
        failedDeployCount: 1,
      });
      await render();
      const failedIndicator = header.querySelector<HTMLElement>(
        '[data-testid="vibe-board-mobile-menu-indicator"]',
      );
      expect(failedIndicator).not.toBeNull();
      expect(failedIndicator?.className).toContain("bg-rose-600");
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "keeps mobile status popover and nested three-dots menu host vitals interactive within viewport bounds and closes mobile popovers cleanly on resize to desktop",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");

      fixture.boardResult = AsyncResult.success({
        ...makeSnapshot({ status: "running", usesWorktrees: true, items: [] }),
        activeDeployCount: 1,
      });
      fixture.boardTerminals = [
        {
          target: {
            environmentId: ENV_ID,
            threadId: `vibe-board-${PROJECT_ID}` as ThreadId,
            terminalId: "term-1",
          },
          state: { hasRunningSubprocess: true },
        },
      ];
      fixture.primaryEnvironmentId = ENV_ID;
      fixture.hostVitalsByEnv.set(ENV_ID, {
        readAt: DateTime.makeUnsafe(0),
        battery: null,
        storage: { freeBytes: 24_000_000_000, totalBytes: 500_000_000_000 },
      });

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const hadDark = document.documentElement.classList.contains("dark");
      try {
        for (const isDark of [false, true]) {
          await page.viewport(375, 812);
          document.documentElement.classList.toggle("dark", isDark);
          await render();

          // Status light popover stays strictly inside the 375px viewport and returns focus to status light after closing Release dialog.
          const light = container.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-status-light"]',
          )!;
          await act(async () => light.click());
          const statusPopover = document.querySelector<HTMLElement>(
            '[data-testid="vibe-board-status-popover"]',
          )!;
          const statusRect = statusPopover.getBoundingClientRect();
          expect(statusRect.left).toBeGreaterThanOrEqual(0);
          expect(statusRect.right).toBeLessThanOrEqual(375.5);
          const openDeploymentsBtn = Array.from(
            statusPopover.querySelectorAll<HTMLButtonElement>("button"),
          ).find((button) => button.textContent?.includes("Open deployments"))!;
          await act(async () => openDeploymentsBtn.click());
          const releaseCloseBtn = container.querySelector<HTMLButtonElement>(
            '[role="dialog"][aria-label="Release & Deploy"] button',
          )!;
          await act(async () => releaseCloseBtn.click());
          expect(document.activeElement).toBe(light);

          // Resizing from mobile to desktop while the status popover is open closes it so it is never orphaned over the desktop header.
          await act(async () => light.click());
          expect(
            document.querySelector('[data-testid="vibe-board-status-popover"]'),
          ).not.toBeNull();
          await page.viewport(1280, 800);
          await render();
          expect(document.querySelector('[data-testid="vibe-board-status-popover"]')).toBeNull();

          // Back to 375px: nested StorageCleanupPopover inside three-dots menu opens cleanly and remains mounted.
          await page.viewport(375, 812);
          await render();
          const menuToggle = container.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-mobile-menu-toggle"]',
          )!;
          expect(menuToggle.getAttribute("aria-label")).toContain("deploying");
          await act(async () => menuToggle.click());
          const menu = document.querySelector<HTMLElement>("#vibe-board-mobile-menu")!;
          const menuRect = menu.getBoundingClientRect();
          expect(menuRect.left).toBeGreaterThanOrEqual(0);
          expect(menuRect.right).toBeLessThanOrEqual(375.5);

          const storageTrigger = menu.querySelector<HTMLButtonElement>(
            '[data-slot="host-vitals-chip"] button',
          )!;
          await act(async () => storageTrigger.click());
          expect(document.body.textContent).toContain("Free up storage space");
          await act(async () => storageTrigger.click());

          // Toggling the project terminal from inside the mobile menu closes the menu cleanly.
          const terminalToggle = menu.querySelector<HTMLButtonElement>(
            'button[aria-label="Show project terminal"]',
          )!;
          await act(async () => terminalToggle.click());
          expect(menuToggle.getAttribute("aria-expanded")).toBe("false");
          const drawerHideBtn = container.querySelector<HTMLButtonElement>(
            '[data-slot="vibe-board-terminal-drawer"] button[aria-label="Hide project terminal"]',
          )!;
          await act(async () => drawerHideBtn.click());

          // Opening Models & settings from the three-dots menu and clicking Hide restores focus to the menu button.
          await act(async () => menuToggle.click());
          const modelsBtn = menu.querySelector<HTMLButtonElement>(
            'button[aria-label="Models and board settings"]',
          )!;
          await act(async () => modelsBtn.click());
          expect(container.querySelector("#vibe-board-model-settings")).not.toBeNull();
          const hideBtn = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Collapse models and board settings"]',
          )!;
          await act(async () => hideBtn.click());
          expect(container.querySelector("#vibe-board-model-settings")).toBeNull();
          expect(document.activeElement).toBe(menuToggle);
        }
      } finally {
        document.documentElement.classList.toggle("dark", hadDark);
        await unmount();
        container.remove();
      }
    },
  );

  it("clears the Needs you column and stale Builder question banner once answered via Steer", async () => {
    const pausedItem: VibeItem = {
      ...makeItem("builder-q-item", "needs-you"),
      title: "Fix build-and-launch timing",
      workerThreadId: "vibe-item:builder-q-item" as ThreadId,
      attention: {
        kind: "owner-question",
        message: 'The Builder asked: "Keep the existing timeout?" Answer it in the Builder chat.',
        at: "2026-12-10T10:05:00.000Z",
      },
    };
    const resumedItem: VibeItem = {
      ...pausedItem,
      status: "working",
      attention: null,
      updatedAt: "2026-12-10T10:06:00.000Z",
    };

    fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [pausedItem] }));
    fixture.steerItem.mockImplementationOnce(async () => {
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [resumedItem] }));
      return {
        _tag: "Success" as const,
        value: {
          delivery: "thread" as const,
          threadId: pausedItem.workerThreadId,
          item: resumedItem,
        },
      };
    });

    const container = document.createElement("div");
    container.style.height = "100dvh";
    document.body.append(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      expect(container.textContent).toContain("Needs you");
      expect(container.textContent).toContain(
        "An agent has a question, so answer it in the ticket's chat.",
      );

      const steerBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Steer Fix build-and-launch timing"]',
      )!;
      await act(async () => steerBtn.click());
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(textarea, "Yes, keep the existing timeout.");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const form = textarea.closest("form")!;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await render();

      expect(fixture.steerItem).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain(
        "An agent has a question, so answer it in the ticket's chat.",
      );
      expect(container.textContent).toContain("Fix build-and-launch timing");
    } finally {
      await unmount();
      container.remove();
    }
  });

  it("recovers an unknown shared Auto-route provider from New Vibe request, persists per project on reopen, and handles disabled/empty states without silent switching", async () => {
    const store = new Map<string, string>();
    const memoryStorage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (key) => store.get(key) ?? null,
      key: (index) => Array.from(store.keys())[index] ?? null,
      removeItem: (key) => {
        store.delete(key);
      },
      setItem: (key, value) => {
        store.set(key, String(value));
      },
    };
    const originalStorageDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: memoryStorage,
    });
    try {
      const codexId = ProviderInstanceId.make("codex");
      const claudePrimaryId = ProviderInstanceId.make("claudeAgent");
      const claudeBackupId = ProviderInstanceId.make("claudeAgent-backup");
      const removedId = ProviderInstanceId.make("removed-account");
      const otherProjectKey = `${ENV_ID}:proj-other`;
      const currentProjectKey = `${ENV_ID}:${PROJECT_ID}`;
      const otherSelection = {
        instanceId: claudeBackupId,
        model: "claude-sonnet-4-6",
      };
      const removedSelection = {
        instanceId: removedId,
        model: "legacy-model",
      };

      const codexProvider: ServerProvider = {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-10T12:00:00.000Z",
        models: [astraModel],
        slashCommands: [],
        skills: [],
      };
      const claudeDisabledProvider: ServerProvider = {
        instanceId: claudePrimaryId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude Primary",
        enabled: false,
        installed: true,
        version: "1.0.0",
        status: "disabled",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-10T12:00:00.000Z",
        models: [
          {
            slug: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const claudeHealthyBackup: ServerProvider = {
        ...claudeDisabledProvider,
        instanceId: claudeBackupId,
        displayName: "Claude Backup",
        enabled: true,
        status: "ready",
      };

      fixture.chatMode = "shared-backend";
      fixture.providerInstances = {
        [claudeBackupId]: { driver: ProviderDriverKind.make("claudeAgent") },
      };
      fixture.sharedBackend = {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        providerSelections: {
          [ProviderDriverKind.make("claudeAgent")]: {
            instanceId: claudePrimaryId,
            model: "claude-sonnet-4-6",
          },
        },
      };
      fixture.configs.set(ENV_ID, {
        providers: [codexProvider, claudeDisabledProvider, claudeHealthyBackup],
        environment: { label: "Studio Mac" },
      });
      fixture.boardResult = AsyncResult.success(makeSnapshot({ items: [] }));

      // Persist an unknown/removed Auto-route selection for this project plus an independent selection for another project.
      window.localStorage.setItem(
        "solla:vibe:autoIntakeModels",
        JSON.stringify({
          [currentProjectKey]: removedSelection,
          [otherProjectKey]: otherSelection,
        }),
      );

      let resolveSubmit:
        | ((value: {
            readonly _tag: "Success";
            readonly value: { readonly threadId: ThreadId };
          }) => void)
        | null = null;
      fixture.autoIntake.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSubmit = resolve;
          }),
      );

      const openNewItemModal = async (rootEl: HTMLElement) => {
        const addButton = Array.from(rootEl.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.includes("New item"),
        );
        expect(addButton).toBeDefined();
        await act(async () => {
          addButton?.click();
        });
      };

      // Pass 1: unknown persisted provider shows Choose provider without silently switching accounts or overwriting storage.
      const container1 = document.createElement("div");
      document.body.append(container1);
      const board1 = renderBoard(container1);
      try {
        await board1.render();
        await openNewItemModal(container1);

        const compactToggle = document.querySelector<HTMLButtonElement>(
          '[data-slot="vibe-auto-model-compact-toggle"]',
        );
        expect(compactToggle?.textContent).toContain("Unavailable");

        const select = document.querySelector<HTMLSelectElement>(
          'select[aria-label="Auto-route provider"]',
        );
        expect(select).not.toBeNull();
        const triggerLabel = select!.closest("label")!;
        expect(select!.disabled).toBe(false);
        expect(triggerLabel.hasAttribute("data-disabled")).toBe(false);
        expect(triggerLabel.textContent).toContain("Choose provider");
        expect(select!.value).toBe("");
        // Claude's saved shared account is disabled, so only codex is offered — never silently switching to claudeBackup.
        expect(Array.from(select!.options, (option) => option.value)).toEqual(["", "codex"]);

        // Storage must remain untouched before the user chooses a replacement.
        const beforeStored = JSON.parse(
          window.localStorage.getItem("solla:vibe:autoIntakeModels") ?? "{}",
        );
        expect(beforeStored[currentProjectKey]).toEqual(removedSelection);
        expect(beforeStored[otherProjectKey]).toEqual(otherSelection);

        // Pick the eligible replacement provider.
        await act(async () => {
          select!.value = "codex";
          select!.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(select!.value).toBe("codex");
        expect(triggerLabel.textContent).toContain("Codex");
        expect(compactToggle?.textContent).toContain(astraModel.name);

        // Verify localStorage updated for this project only and preserved other project's saved selection.
        const afterStored = JSON.parse(
          window.localStorage.getItem("solla:vibe:autoIntakeModels") ?? "{}",
        );
        expect(afterStored[currentProjectKey]).toMatchObject({
          instanceId: codexId,
          model: astraModel.slug,
        });
        expect(afterStored[otherProjectKey]).toEqual(otherSelection);

        // While creating a request, VibeSharedProvider is visibly and functionally disabled.
        const autoTextarea = document.querySelector<HTMLTextAreaElement>("#vibe-auto-prompt")!;
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            "value",
          )?.set;
          setter?.call(autoTextarea, "Verify provider recovery");
          autoTextarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const submitButton = Array.from(
          document.querySelectorAll<HTMLButtonElement>("button"),
        ).find((button) => button.textContent?.includes("Auto-route"))!;
        await act(async () => {
          submitButton.click();
        });
        expect(select!.disabled).toBe(true);
        expect(triggerLabel.hasAttribute("data-disabled")).toBe(true);

        await act(async () => {
          resolveSubmit?.({
            _tag: "Success",
            value: { threadId: "thread-intake-recovered" as ThreadId },
          });
        });
      } finally {
        await board1.unmount();
        container1.remove();
      }

      // Pass 2: remounting VibeBoardPage and reopening New Vibe request restores the chosen provider/model/account.
      const container2 = document.createElement("div");
      document.body.append(container2);
      const board2 = renderBoard(container2);
      try {
        await board2.render();
        await openNewItemModal(container2);

        const select = document.querySelector<HTMLSelectElement>(
          'select[aria-label="Auto-route provider"]',
        )!;
        const triggerLabel = select.closest("label")!;
        expect(select.disabled).toBe(false);
        expect(select.value).toBe("codex");
        expect(triggerLabel.textContent).toContain("Codex");
        const wrapper = select.closest('[data-slot="vibe-shared-provider"]')!;
        expect(wrapper.textContent).toContain(astraModel.name);
        expect(wrapper.textContent).toContain("Codex");
      } finally {
        await board2.unmount();
        container2.remove();
      }

      // Pass 3: when zero eligible providers exist, control stays cleanly disabled with No providers available.
      window.localStorage.setItem(
        "solla:vibe:autoIntakeModels",
        JSON.stringify({ [currentProjectKey]: removedSelection }),
      );
      fixture.configs.set(ENV_ID, {
        providers: [claudeDisabledProvider],
        environment: { label: "Studio Mac" },
      });
      const container3 = document.createElement("div");
      document.body.append(container3);
      const board3 = renderBoard(container3);
      try {
        await board3.render();
        await openNewItemModal(container3);

        const select = document.querySelector<HTMLSelectElement>(
          'select[aria-label="Auto-route provider"]',
        )!;
        const triggerLabel = select.closest("label")!;
        expect(select.disabled).toBe(true);
        expect(triggerLabel.hasAttribute("data-disabled")).toBe(true);
        expect(triggerLabel.textContent).toContain("No providers available");
      } finally {
        await board3.unmount();
        container3.remove();
      }
    } finally {
      if (originalStorageDesc) {
        Object.defineProperty(window, "localStorage", originalStorageDesc);
      } else {
        delete (window as { localStorage?: Storage }).localStorage;
      }
    }
  });

  describe("remembered phone lane", () => {
    const OTHER_ENV_ID = "env-2" as EnvironmentId;
    let store: Map<string, string>;

    beforeEach(() => {
      store = new Map();
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      });
      fixture.boardResult = AsyncResult.success(makeSnapshot({}));
    });

    const openBoard = async () => {
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const board = renderBoard(container);
      await board.render();
      return {
        container,
        render: board.render,
        leave: async () => {
          await board.unmount();
          container.remove();
        },
      };
    };
    const lanes = (container: HTMLElement) =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('[aria-label="Board columns"] [role="tab"]'),
      );
    const lane = (container: HTMLElement, label: string) =>
      lanes(container).find((tab) => tab.firstElementChild?.textContent === label)!;
    const selected = (container: HTMLElement) =>
      lanes(container)
        .filter((tab) => tab.getAttribute("aria-selected") === "true")
        .map((tab) => tab.firstElementChild?.textContent);
    const remember = (lanesByBoard: Record<string, string>) =>
      store.set(MOBILE_COLUMN_STORAGE_KEY, JSON.stringify(lanesByBoard));

    it("returns to the lane chosen by tap or keyboard after leaving the board", async () => {
      const first = await openBoard();
      try {
        expect(selected(first.container)).toEqual(["Queue"]);
        await act(async () => lane(first.container, "In review").click());
      } finally {
        await first.leave();
      }

      const second = await openBoard();
      try {
        expect(selected(second.container)).toEqual(["In review"]);
        await act(async () =>
          lane(second.container, "In review").dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
          ),
        );
        expect(selected(second.container)).toEqual(["Staged"]);
      } finally {
        await second.leave();
      }

      const third = await openBoard();
      try {
        expect(selected(third.container)).toEqual(["Staged"]);
      } finally {
        await third.leave();
      }
    });

    it("keeps each board's lane apart when the board changes in place", async () => {
      const { container, render, leave } = await openBoard();
      try {
        await act(async () => lane(container, "In progress").click());
        await render(OTHER_ENV_ID);
        expect(selected(container)).toEqual(["Queue"]);
        await act(async () => lane(container, "Staged").click());
        await render(ENV_ID);
        expect(selected(container)).toEqual(["In progress"]);
        await render(OTHER_ENV_ID);
        expect(selected(container)).toEqual(["Staged"]);
      } finally {
        await leave();
      }
    });

    it("shows Queue while Needs you is empty without forgetting the choice", async () => {
      remember({ [`${ENV_ID}:${PROJECT_ID}`]: "needs-you" });
      const before = store.get(MOBILE_COLUMN_STORAGE_KEY);
      fixture.boardResult = AsyncResult.initial(true);
      const { container, render, leave } = await openBoard();
      try {
        expect(lanes(container)).toHaveLength(0);
        fixture.boardResult = AsyncResult.success(makeSnapshot({}));
        await render();
        expect(selected(container)).toEqual(["Queue"]);
        expect(store.get(MOBILE_COLUMN_STORAGE_KEY)).toBe(before);

        fixture.boardResult = AsyncResult.success(
          makeSnapshot({ items: [makeItem("attention", "needs-you")] }),
        );
        await render();
        expect(selected(container)).toEqual(["Needs you"]);

        // Choosing the lane already on screen as the fallback is still a choice.
        fixture.boardResult = AsyncResult.success(makeSnapshot({}));
        await render();
        await act(async () => lane(container, "Queue").click());
        expect(JSON.parse(store.get(MOBILE_COLUMN_STORAGE_KEY)!)).toEqual({
          [`${ENV_ID}:${PROJECT_ID}`]: "queue",
        });
      } finally {
        await leave();
      }
    });

    it.each([
      ["corrupt JSON", "{"],
      ["null", "null"],
      ["a list", '["done"]'],
      ["an unknown lane", `{"${ENV_ID}:${PROJECT_ID}":"archive"}`],
      ["a lane of the wrong type", `{"${ENV_ID}:${PROJECT_ID}":{"lane":"done"}}`],
    ])("falls back to Queue when storage holds %s", async (_, raw) => {
      store.set(MOBILE_COLUMN_STORAGE_KEY, raw);
      const { container, leave } = await openBoard();
      try {
        expect(selected(container)).toEqual(["Queue"]);
      } finally {
        await leave();
      }
    });

    it("keeps other boards' lanes when one entry is unknown", async () => {
      remember({
        [`${ENV_ID}:${PROJECT_ID}`]: "archive",
        [`${OTHER_ENV_ID}:${PROJECT_ID}`]: "done",
      });
      const { container, render, leave } = await openBoard();
      try {
        await act(async () => lane(container, "In review").click());
        await render(OTHER_ENV_ID);
        expect(selected(container)).toEqual(["Staged"]);
      } finally {
        await leave();
      }
    });

    defineTest.runIf(inBrowser)(
      "browser geometry brings a remembered lane into view on a narrow phone without moving the board",
      async () => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(320, 700);
        remember({ [`${ENV_ID}:${PROJECT_ID}`]: "done" });
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({
            items: [
              makeItem("attention", "needs-you"),
              ...Array.from({ length: 28 }, (_, index) => makeItem(`done-${index}`, "done")),
            ],
          }),
        );
        const { container, leave } = await openBoard();
        try {
          expect(selected(container)).toEqual(["Staged"]);
          const strip = container.querySelector<HTMLElement>('[aria-label="Board columns"]')!;
          const expectSelectedInView = () => {
            const tab = strip.querySelector('[aria-selected="true"]')!.getBoundingClientRect();
            const box = strip.getBoundingClientRect();
            expect(tab.left).toBeGreaterThanOrEqual(box.left);
            expect(tab.right).toBeLessThanOrEqual(box.right);
          };
          expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
          expect(strip.scrollLeft).toBeGreaterThan(0);
          expectSelectedInView();
          expect(container.querySelector(boardScrollportSelector)!.scrollTop).toBe(0);

          await act(async () => lane(container, "Queue").click());
          expect(strip.scrollLeft).toBe(0);
          expectSelectedInView();
        } finally {
          await leave();
        }
      },
    );
  });

  it("blocks same-tick double-clicks on board Pause and Clear done controls while in flight", async () => {
    fixture.updateBoard.mockClear();
    fixture.clearDone.mockClear();
    let resolvePause!: () => void;
    fixture.updateBoard.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePause = () =>
            resolve({
              _tag: "Success",
              value: makeSnapshot({ status: "paused", items: [doneItem] }).board!,
            } as never);
        }),
    );

    const doneItem = makeItem("item-done-1", "done");
    fixture.boardResult = AsyncResult.success(
      makeSnapshot({
        status: "running",
        items: [doneItem],
      }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      await render();
      const pauseBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Pause Vibe board"]',
      );
      expect(pauseBtn).not.toBeNull();
      await act(async () => {
        pauseBtn!.click();
        pauseBtn!.click();
      });
      expect(fixture.updateBoard).toHaveBeenCalledTimes(1);
      expect(pauseBtn?.disabled).toBe(true);
      await act(async () => {
        resolvePause();
      });

      let resolveClear!: () => void;
      fixture.clearDone.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveClear = () => resolve({ _tag: "Success", value: { deletedCount: 1 } });
          }),
      );
      const clearBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("Clear"),
      );
      if (clearBtn) {
        await act(async () => {
          clearBtn.click();
          clearBtn.click();
        });
        expect(fixture.clearDone).toHaveBeenCalledTimes(1);
        await act(async () => {
          resolveClear();
        });
      }
    } finally {
      await unmount();
      container.remove();
    }
  });

  defineTest(
    "shows active and waiting counts in both In progress headers",
    async () => {
      const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
      if (page) await import("../../index.css");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        for (const [active, waiting, reviewing, label] of [
          [6, 0, 0, "6"],
          [5, 1, 0, "5 • 1"],
          [3, 2, 0, "3 • 2"],
          [2, 2, 1, "2 • 2"],
          [0, 2, 0, "0 • 2"],
          [12, 10, 0, "12 • 10"],
          [1, 0, 0, "1"],
        ] as const) {
          fixture.boardResult = AsyncResult.success(
            makeSnapshot({
              usesWorktrees: true,
              maxConcurrentAgents: 3,
              items: [
                ...Array.from({ length: reviewing }, (_, i) =>
                  makeItem("reviewing-" + i, "reviewing"),
                ),
                ...Array.from({ length: active }, (_, i) => makeItem("active-" + i, "working")),
                ...Array.from({ length: waiting }, (_, i) =>
                  makeItem("waiting-" + i, i % 2 ? "waiting-merge" : "waiting-resource"),
                ),
                makeItem("queued", "queued"),
              ],
            }),
          );
          await render();
          const badge = container.querySelector<HTMLElement>(
            '[data-slot="vibe-in-progress-count"]',
          )!;
          const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) =>
            t.textContent?.startsWith("In progress"),
          )!;
          expect(badge.firstElementChild?.textContent).toBe(label);
          expect(tab.lastElementChild?.textContent).toBe(label);
          // Reviews hold slots too, so slot use can differ from the working count.
          const detail = `${active} working, ${waiting} waiting, ${active + waiting} total. Agent slots in use: ${active + reviewing} of 3.`;
          expect(badge.tabIndex).toBe(0);
          expect(tab.getAttribute("aria-label")).toBe("In progress, " + detail);
          expect(tab.title).toBe(detail);
          expect(badge.querySelector(".sr-only")?.textContent).toBe(detail);
          if (waiting) {
            const waitingClass = (scope: HTMLElement) =>
              scope.querySelector('[aria-hidden="true"] > span')?.className;
            expect(waitingClass(badge)).toContain("text-yellow-800");
            const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
            const queueTab = tabs.find((t) => t.textContent?.startsWith("Queue"))!;
            await act(async () => tab.click());
            expect(waitingClass(tab)).toBe("text-inherit");
            await act(async () => queueTab.click());
            expect(waitingClass(tab)).toContain("text-yellow-800");
          }
          if (page && active === 12) {
            for (const width of [1280, 320]) {
              await act(async () => page.viewport(width, 760));
              await render();
              const visible = width === 320 ? tab : badge;
              if (width === 320) {
                await act(async () => tab.click());
                expect(tab.getAttribute("aria-selected")).toBe("true");
              } else {
                await act(async () => badge.focus());
                expect(document.activeElement).toBe(badge);
                const popup = () => document.querySelector('[data-slot="tooltip-popup"]');
                await vi.waitFor(async () => {
                  await act(
                    async () =>
                      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
                  );
                  expect(popup()?.textContent).toContain(detail);
                });
                await act(async () => badge.blur());
                await vi.waitFor(async () => {
                  await act(
                    async () =>
                      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
                  );
                  expect(popup()).toBeNull();
                });
              }
              expect(visible.clientWidth).toBeGreaterThan(0);
              expect(visible.scrollWidth).toBeLessThanOrEqual(visible.clientWidth + 1);
              expect(visible.getBoundingClientRect().height).toBeLessThan(32);
            }
          }
        }
      } finally {
        await unmount();
        container.remove();
      }
    },
    20000,
  );

  defineTest(
    "browser geometry says on every card what to do or what is happening, in the same space",
    async () => {
      const at = new Date(fixture.nowMs - 60_000).toISOString();
      const cleanup =
        "Reviewer session interrupted. Interrupted jobs last observed as node (4711). No surviving processes. Partial logs and reports are evidence only.";
      const note = (itemId: string, id: string, text: string): VibeNote => ({
        noteId: id as VibeNoteId,
        itemId: itemId as VibeItemId,
        kind: "system",
        text,
        createdAt: at,
      });
      const working = (patch: Partial<VibeItem>): VibeItem => ({
        ...makeItem("running", "working"),
        workerActivityState: "running",
        lastWorkerActivityAt: at,
        ...patch,
      });
      const blocked: VibeItem = {
        ...makeItem("blocked", "needs-you"),
        attention: {
          kind: "no-submit",
          message: "Inspection blocked. C1 (The file opens) · no device at 0123456789abcdef",
          at,
        },
      };
      const edited: VibeItem = {
        ...makeItem("edited", "needs-you"),
        attention: { kind: "owner-attestation", message: "Review passed. Only C2 remains.", at },
      };
      const show = (item: VibeItem, notes: ReadonlyArray<VibeNote>) => {
        fixture.boardResult = AsyncResult.success(
          makeSnapshot({ status: "running", items: [item, blocked, edited], notes: [...notes] }),
        );
      };
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const card = (id: string) => container.querySelector<HTMLElement>(`#vibe-item-card-${id}`)!;
      const states: ReadonlyArray<readonly [VibeItem, ReadonlyArray<VibeNote>, string]> = [
        [working({}), [note("running", "n1", cleanup)], "The Builder is working on this ticket."],
        [
          working({}),
          [
            note(
              "running",
              "n1",
              "Building the export dialog and checking that every layer keeps its name, its order and its blend mode when the file is opened again on another computer.",
            ),
            note("running", "n2", cleanup),
          ],
          "Building the export dialog",
        ],
        [
          working({ workerActivityState: "retrying", consecutiveInterruptCount: 1 }),
          [note("running", "n1", cleanup)],
          "Interrupted, starting again.",
        ],
        [
          working({ workerActivityState: "retrying", consecutiveInterruptCount: 2 }),
          [],
          "Interrupted 2x, last 1m ago",
        ],
        [
          working({ workerActivityState: "running", consecutiveInterruptCount: 2 }),
          [],
          "Interrupted 2x, working again.",
        ],
        [working({ advisorThreadId: "advisor" as ThreadId }), [], "The Advisor is looking"],
        [working({ reviewRound: 12 }), [], "The Builder is fixing round 12 findings."],
        [
          working({ mergeResolution: stoppedPriorityMerge().mergeResolution! }),
          [],
          "The Builder is preparing the merge.",
        ],
      ];
      try {
        const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
        if (page) await import("../../index.css");
        for (const width of page ? [320, 430, 1280] : [1280]) {
          if (page) await act(async () => page.viewport(width, 820));
          const lane = async (name: RegExp) => {
            if (page && width < 768) await act(async () => page.getByRole("tab", { name }).click());
          };
          const heights = new Set<number>();
          for (const [item, notes, text] of states) {
            show(item, notes);
            await render();
            await lane(/^In progress/);
            expect(card("running").textContent).toContain(text);
            expect(card("running").textContent).not.toContain("Interrupted jobs");
            const line = card("running").querySelector<HTMLElement>(
              '[data-testid="vibe-item-activity-running"], [data-testid="vibe-item-interrupt-rollup-running"]',
            )!;
            if (page) {
              heights.add(Math.round(line.getBoundingClientRect().height));
              expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth + 1);
              // An agent's own note may be cut. What Solla says itself fits.
              const said = line.querySelector("p")!;
              if (!text.startsWith("Building"))
                expect(said.scrollHeight, text).toBeLessThanOrEqual(said.clientHeight + 1);
            }
          }
          // Whatever the text says, the cards below it stay where they are.
          expect(heights.size).toBeLessThanOrEqual(1);

          await lane(/^Needs you/);
          expect(card("blocked").textContent).toContain(
            "The Builder is stuck on a check, so open its chat to see what it needs.",
          );
          expect(card("blocked").textContent).not.toContain("Inspection blocked");
          const sentence = card("blocked").querySelector<HTMLElement>(
            '[data-testid="vibe-item-attention-blocked"]',
          )!;
          if (page) {
            // Nothing of the sentence is cut off.
            expect(sentence.scrollHeight).toBeLessThanOrEqual(sentence.clientHeight + 1);
          }
          // Retry would send the ticket back to the Builder, which is not what it needs.
          expect(container.querySelector('button[aria-label="Retry Item blocked"]')).not.toBeNull();
          expect(container.querySelector('button[aria-label="Retry Item edited"]')).toBeNull();
          const banner = container.querySelector('[data-testid="vibe-board-attention-banner"]')!;
          expect(banner.textContent).toContain("so open its chat to see what it needs.");
          expect(banner.textContent).not.toContain("0123456789abcdef");
        }
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "browser geometry cuts no sentence off in the board banner, the queue hold or the card",
    async () => {
      const { page } = await import("vite-plus/test/browser");
      await import("../../index.css");
      const at = "2026-12-26T10:00:00.000Z";
      const ask =
        "Connect the test phone to this computer, unlock it, open the export screen, and confirm that the file opens, then retry.";
      expect(ask).toHaveLength(VIBE_ATTENTION_ASK_MAX_LENGTH);
      const pauses: ReadonlyArray<readonly [NonNullable<VibeItem["attention"]>, string]> = [
        [
          { kind: "turn-failed", message: "The fix is merged at 0123456789ab.", at },
          "The fix is merged but could not be deployed, so fix the cause in the technical note and retry the deploy.",
        ],
        [
          { kind: "review-commit-blocked", message: "Git refused the commit.", at },
          "Solla could not save the checked files to Git, so fix the cause in the technical note, then retry.",
        ],
        [
          { kind: "merge-blocked", message: "The release check of 3 tickets failed.", at },
          "The merge check found a problem in this merge group, so read it, then retry or undo the group.",
        ],
        [{ kind: "no-submit", message: "Inspection blocked. C1 · no device", at, ask }, ask],
      ];
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      const expectWhole = (selector: string, sentence: string) => {
        const element = container.querySelector<HTMLElement>(selector)!;
        expect(element.textContent).toContain(sentence);
        expect(element.scrollHeight).toBeLessThanOrEqual(element.clientHeight + 1);
        expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
        // Block text can also be hidden by a parent that ends too early.
        const strip = element.closest<HTMLElement>("[data-testid]")!;
        expect(strip.scrollHeight).toBeLessThanOrEqual(strip.clientHeight + 1);
      };
      try {
        for (const width of [320, 375, 430, 1280]) {
          await act(async () => page.viewport(width, 820));
          for (const [attention, sentence] of pauses) {
            fixture.boardResult = AsyncResult.success(
              makeSnapshot({
                status: "running",
                items: [{ ...makeItem("paused", "needs-you"), attention }],
              }),
            );
            await render();
            if (width < 768)
              await act(async () => page.getByRole("tab", { name: /^Needs you/ }).click());
            expectWhole(
              '[data-testid="vibe-board-attention-banner"] [data-slot="vibe-board-strip-title"]',
              sentence,
            );
            expectWhole('[data-testid="vibe-item-attention-paused"]', sentence);

            fixture.boardResult = AsyncResult.success(
              makeSnapshot({
                items: [{ ...stoppedPriorityMerge(), attention }, makeItem("waiting", "queued")],
              }),
            );
            await render();
            expectWhole('[data-testid="vibe-queue-hold-reason"]', `Stopped: ${sentence}`);
          }
        }
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  defineTest(
    "offers direct Retry once per request on Needs you cards with stale activity",
    async () => {
      const at = new Date(Date.now() - 18 * 60000).toISOString();
      const item: VibeItem = {
        ...makeItem("blocked", "needs-you"),
        title: "Check GPU results",
        workerActivityState: "retrying",
        lastWorkerActivityAt: at,
        attention: { kind: "turn-failed", message: "The agent's turn failed.", at },
      };
      fixture.boardResult = AsyncResult.success(makeSnapshot({ status: "running", items: [item] }));
      fixture.retryItem.mockClear().mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("Worker unavailable")),
      });
      const toast = vi.spyOn(toastManager, "add");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const { render, unmount } = renderBoard(container);
      try {
        const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
        if (page) {
          await import("../../index.css");
          await page.viewport(1280, 820);
        }
        await render();
        const retryButton = () =>
          container.querySelector<HTMLButtonElement>(
            'button[aria-label="Retry Check GPU results"]',
          )!;
        let retry = retryButton();
        expect(retry.textContent).toBe("Retry");
        expect(container.textContent).not.toContain("Retrying");
        expect(container.textContent).toContain(
          "The Builder ran into an error, so retry to let it carry on.",
        );
        expect(container.textContent).not.toContain("The agent's turn failed.");
        if (page) {
          for (const width of [1280, 375]) {
            await act(async () => page.viewport(width, 820));
            await render();
            if (width === 375)
              await act(async () => page.getByRole("tab", { name: /^Needs you/ }).click());
            document.documentElement.classList.toggle("dark", width === 375);
            await act(async () => {
              await new Promise((r) => setTimeout(r, 80));
            });
            // A phone mounts the card only once its lane is open.
            retry = retryButton();
            retry.scrollIntoView({ block: "center" });
            expect(retry.getBoundingClientRect().height).toBeGreaterThan(0);
            expect(retry.getBoundingClientRect().height).toBeLessThan(40);
          }
        }
        await act(async () => {
          retry.click();
          retry.click();
        });
        expect(fixture.retryItem).toHaveBeenCalledTimes(1);
        expect(fixture.retryItem).toHaveBeenCalledWith({
          environmentId: expect.any(String),
          input: { itemId: item.itemId },
        });
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ type: "error", description: "Worker unavailable" }),
        );
        expect(retry.disabled).toBe(false);
        await act(async () => retry.click());
        expect(fixture.retryItem).toHaveBeenCalledTimes(2);
      } finally {
        toast.mockRestore();
        document.documentElement.classList.remove("dark");
        await unmount();
        container.remove();
      }
    },
  );

  defineTest(
    "browser geometry displays live worker activity freshness pills, rolled-up interrupt previews, and stalled card highlights cleanly without inflating compact controls",
    async () => {
      const now = Date.now();
      const twoMinAgo = new Date(now - 2 * 60_000).toISOString();
      const oneMinAgo = new Date(now - 60_000).toISOString();
      const fourMinAgo = new Date(now - 4 * 60_000).toISOString();
      const twoHoursAgo = new Date(now - 2 * 60 * 60_000).toISOString();

      const activeItem: VibeItem = {
        ...makeItem("item-active", "working"),
        title: "Stream live worker telemetry",
        workerActivityState: "running",
        lastWorkerActivityAt: twoMinAgo,
        consecutiveInterruptCount: 0,
        updatedAt: twoHoursAgo,
      };
      const retryingItem: VibeItem = {
        ...makeItem("item-retrying", "reviewing"),
        title: "Review rolled-up interrupts",
        workerActivityState: "retrying",
        lastWorkerActivityAt: oneMinAgo,
        consecutiveInterruptCount: 2,
        updatedAt: twoHoursAgo,
      };
      const stalledItem: VibeItem = {
        ...makeItem("item-stalled", "needs-you"),
        title: "Resolve repeated provider disconnect",
        workerActivityState: "stalled",
        lastWorkerActivityAt: fourMinAgo,
        consecutiveInterruptCount: 3,
        updatedAt: fourMinAgo,
        attention: {
          kind: "turn-failed",
          message:
            "Builder interrupted 3 consecutive times with no progress. Inspect the latest logs or click Retry to continue.",
          at: fourMinAgo,
        },
      };
      const plainDoneItem: VibeItem = {
        ...makeItem("item-done-clean", "done"),
        title: "Completed cleanup",
        workerActivityState: "running",
        lastWorkerActivityAt: oneMinAgo,
      };

      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          status: "running",
          items: [activeItem, retryingItem, stalledItem, plainDoneItem],
          notes: [
            {
              noteId: "note-retry-rollup" as VibeNoteId,
              itemId: retryingItem.itemId,
              kind: "system",
              text: "Reviewer session was interrupted before finishing. Retrying automatically.",
              createdAt: oneMinAgo,
              repeatCount: 2,
              firstCreatedAt: fourMinAgo,
              lastOccurredAt: oneMinAgo,
              recentTimestamps: [fourMinAgo, oneMinAgo],
            },
          ],
        }),
      );

      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      try {
        const browserPage = inBrowser ? (await import("vite-plus/test/browser")).page : null;
        if (inBrowser && browserPage) {
          await import("../../index.css");
          await browserPage.viewport(1280, 820);
        }
        await render();

        // Working card keeps live freshness pill visible even with footer controls (Stop/Steer).
        const activeBadge = container.querySelector<HTMLElement>(
          '[data-testid="vibe-item-worker-activity-item-active"]',
        );
        expect(activeBadge).not.toBeNull();
        expect(activeBadge?.textContent).toContain("Active 2m ago");
        expect(activeBadge?.getAttribute("title")).toContain("last worker activity");
        expect(activeBadge?.getAttribute("title")).toContain("Last lane change");
        if (inBrowser) {
          expect(activeBadge!.getBoundingClientRect().height).toBeLessThan(32);
        }

        // Retrying card displays retrying freshness + rolled-up preview line without duplicating interrupt count.
        const retryingBadge = container.querySelector<HTMLElement>(
          '[data-testid="vibe-item-worker-activity-item-retrying"]',
        );
        expect(retryingBadge?.textContent).toContain("Retrying · 1m ago");
        const rollupPreview = container.querySelector(
          '[data-testid="vibe-item-interrupt-rollup-item-retrying"]',
        );
        expect(rollupPreview?.textContent).toContain("Interrupted 2x, last 1m ago");

        // Stalled card in Needs you shows prominent stalled freshness, interrupt count, and alert highlight.
        const stalledBadge = container.querySelector<HTMLElement>(
          '[data-testid="vibe-item-worker-activity-item-stalled"]',
        );
        expect(stalledBadge?.textContent).toContain("Stalled · 4m ago");
        expect(stalledBadge?.getAttribute("data-worker-activity-state")).toBe("stalled");
        expect(
          container.querySelector('[data-testid="vibe-item-interrupt-count-item-stalled"]')
            ?.textContent,
        ).toContain("3x interrupted");
        expect(container.querySelector('[data-stalled-alert="true"]')?.textContent).toContain(
          "The Builder kept getting interrupted, so retry, or open its chat if it happens again.",
        );

        // Completed items never display live worker freshness clutter.
        expect(
          container.querySelector('[data-testid="vibe-item-worker-activity-item-done-clean"]'),
        ).toBeNull();

        if (inBrowser && browserPage) {
          // Verify zero horizontal page overflow at desktop and mobile widths in both themes.
          document.documentElement.classList.remove("dark");
          await act(async () => {
            await new Promise((r) => setTimeout(r, 40));
          });
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
            document.documentElement.clientWidth + 2,
          );
          document.documentElement.classList.add("dark");
          await act(async () => {
            await new Promise((r) => setTimeout(r, 40));
          });
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
            document.documentElement.clientWidth + 2,
          );
          await browserPage.viewport(375, 812);
          await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
          });
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
            document.documentElement.clientWidth + 2,
          );
        }
      } finally {
        document.documentElement.classList.remove("dark");
        await unmount();
        container.remove();
      }
    },
  );

  it("shows live deployment ETA progress in Done tab deployment bars across no-estimate, revision, overdue, and terminal states", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:05:00.000Z"));
    const container = document.createElement("div");
    container.style.width = "340px";
    container.style.height = "100dvh";
    document.body.appendChild(container);
    const { render, unmount } = renderBoard(container);
    try {
      const baseRunning: VibeReleaseHistoryEntry = {
        releaseId: "rel-done-eta" as VibeReleaseId,
        projectId: PROJECT_ID,
        baseBranch: "main",
        releaseVersion: "v2.0.0",
        status: "shipped",
        autoApproved: false,
        itemIds: [],
        itemTitles: ["ETA progress item"],
        landedCommits: ["deadbeef"],
        createdAt: "2026-12-19T12:00:00.000Z",
        shippedAt: "2026-12-19T12:00:00.000Z",
        deployStatus: "running",
        deployThreadId: "vibe-deploy:rel-done-eta:1" as ThreadId,
        deploySummary: null,
        deployError: null,
        deployStartedAt: "2026-12-19T12:00:00.000Z",
        deployCompletedAt: null,
        deployFailureAcknowledgedAt: null,
      };

      // 1. Running deployment with no ETA preserves existing banner without progress bar.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 1,
          recentReleases: [baseRunning],
        }),
      );
      await render();
      const manualBanner = () =>
        container.querySelector<HTMLElement>('[data-slot="vibe-manual-deploy-banner"]');
      expect(manualBanner()?.textContent).toContain("Deploying");
      expect(manualBanner()?.querySelector('[data-slot="vibe-deploy-eta"]')).toBeNull();

      // 2. Setting ETA renders estimated progress (25% at 5m/20m) inside Done manual banner.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 1,
          recentReleases: [
            {
              ...baseRunning,
              deployEstimatedCompletionAt: "2026-12-19T12:20:00.000Z",
              deployEtaUpdatedAt: "2026-12-19T12:02:00.000Z",
            },
          ],
        }),
      );
      await render();
      expect(
        manualBanner()?.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent,
      ).toContain("Est. finish");
      expect(
        manualBanner()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
      ).toBe("25");

      // 3. Advancing controlled clock 5m advances progress to 50%.
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      expect(
        manualBanner()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
      ).toBe("50");

      // 4. Revising ETA to 12:40 recalculates progress cleanly to 25% (10m/40m) and works in auto-deploy active banner too.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "auto",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 1,
          recentReleases: [
            {
              ...baseRunning,
              deployEstimatedCompletionAt: "2026-12-19T12:40:00.000Z",
              deployEtaUpdatedAt: "2026-12-19T12:10:00.000Z",
            },
          ],
        }),
      );
      await render();
      const autoBanner = container.querySelector<HTMLElement>(
        '[data-slot="vibe-active-deployments-banner"]',
      );
      expect(
        autoBanner?.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent,
      ).toContain("Est. finish");
      expect(autoBanner?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
        "25",
      );

      // 5. Passing ETA shows Still running + Estimate expired until a real terminal result arrives.
      await act(async () => {
        vi.advanceTimersByTime(31 * 60_000);
      });
      expect(
        autoBanner
          ?.querySelector('[data-slot="vibe-deploy-eta"]')
          ?.getAttribute("data-deploy-eta-state"),
      ).toBe("overdue");
      expect(
        autoBanner?.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent,
      ).toContain("Still running");

      // 6. Terminal completion clears the banner and ETA.
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          deployMode: "auto",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 0,
          recentReleases: [
            {
              ...baseRunning,
              deployStatus: "succeeded",
              deployEstimatedCompletionAt: null,
              deployCompletedAt: "2026-12-19T12:42:00.000Z",
            },
          ],
        }),
      );
      await render();
      expect(container.querySelector('[data-slot="vibe-deploy-eta"]')).toBeNull();
    } finally {
      vi.useRealTimers();
      await unmount();
      container.remove();
    }
  });

  describe("search inside a lane", () => {
    const named = (
      id: string,
      status: VibeItem["status"],
      title: string,
      rest: Partial<VibeItem> = {},
    ): VibeItem => ({ ...makeItem(id, status), title, ...rest });
    const queue = [
      named("q0", "queued", "Rename the header"),
      named("q1", "queued", "Fix the login redirect", { priority: "high" }),
      named("q2", "queued", "Dark mode colors", { description: "Covers the login page." }),
      named("q3", "queued", "Speed up the board"),
      named("q4", "queued", "Login"),
    ].map((item, position) => ({ ...item, position }));

    async function open(items: ReadonlyArray<VibeItem>, usesWorktrees = true) {
      const snapshot = makeSnapshot({ items, usesWorktrees });
      fixture.boardResult = AsyncResult.success(snapshot);
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const board = renderBoard(container);
      await board.render();
      const button = (label: string) =>
        container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      const bar = (lane: string) =>
        container.querySelector<HTMLElement>(`[role="search"][aria-label="Search ${lane}"]`);
      const input = (lane: string) => bar(lane)!.querySelector("input")!;
      return {
        ...board,
        snapshot,
        container,
        button,
        bar,
        input,
        click: (element: HTMLElement) => act(async () => element.click()),
        /** Presses a key in the lane's search, and tells whether the rest of the page got it too. */
        async press(lane: string, init: KeyboardEventInit) {
          const reached = vi.fn();
          document.addEventListener("keydown", reached);
          await act(async () => {
            input(lane).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
          });
          document.removeEventListener("keydown", reached);
          return reached.mock.calls.length > 0;
        },
        /** Replaces what is typed in the lane's search. */
        async type(lane: string, value: string) {
          await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
              input(lane),
              value,
            );
            input(lane).dispatchEvent(new Event("input", { bubbles: true }));
          });
        },
        count: (lane: string) => bar(lane)?.querySelector('[role="status"]')?.textContent,
        cards: () =>
          [...container.querySelectorAll('[id^="vibe-item-card-"]')].map((card) =>
            card.id.slice("vibe-item-card-".length),
          ),
        marked: (id: string) =>
          [...container.querySelectorAll(`#vibe-item-card-${id} mark`)].map(
            (mark) => mark.textContent,
          ),
        text: (label: string) =>
          [...container.querySelectorAll<HTMLButtonElement>("button")].find(
            (entry) => entry.textContent?.trim() === label && entry.checkVisibility?.() !== false,
          ),
        tab: (label: string) =>
          [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((entry) =>
            entry.textContent?.startsWith(label),
          )!,
        async close() {
          await board.unmount();
          container.remove();
        },
      };
    }

    it("shows the best matches first, counts and marks them, and leaves the other lanes alone", async () => {
      const board = await open([...queue, named("w", "working", "Login screen")]);
      try {
        expect(board.count("Queue")).toBe("");
        expect(board.cards()).toEqual(["q0", "q1", "q2", "q3", "q4", "w"]);

        await board.type("Queue", "login");
        // Exact title, word in a title, description. The working ticket is in another lane.
        expect(board.cards()).toEqual(["q4", "q1", "q2", "w"]);
        expect(board.count("Queue")).toBe("3 of 5 tickets match");
        expect(board.marked("q4")).toEqual(["Login"]);
        expect(board.marked("q1")).toEqual(["login"]);
        expect(board.marked("q2")).toEqual([]);
        expect(board.marked("w")).toEqual([]);
        // The lane still says how many tickets it has.
        expect(board.tab("Queue").textContent).toBe("Queue5");

        await board.type("Queue", "high");
        expect(board.cards()).toEqual(["q1", "w"]);
        await board.type("Queue", "   ");
        expect(board.cards()).toEqual(["q0", "q1", "q2", "q3", "q4", "w"]);
        expect(board.count("Queue")).toBe("");
      } finally {
        await board.close();
      }
    });

    it("shows every lane's search bar from the start, also in an empty lane", async () => {
      const lanes = ["Queue", "In progress", "In review", "Staged"];
      for (const [items, shown] of [
        [[], lanes],
        [[named("n", "needs-you", "Pick a color")], [...lanes, "Needs you"]],
        [
          [
            named("c", "needs-you", "Old idea", {
              attention: {
                kind: "reviewer-edit-cancelled",
                message: "Stopped.",
                at: "2026-12-10T11:00:00.000Z",
              },
            }),
          ],
          [...lanes, "Cancelled"],
        ],
      ] as const) {
        const board = await open(items);
        try {
          expect(board.container.querySelectorAll('[role="search"]')).toHaveLength(shown.length);
          for (const lane of shown) {
            expect(board.input(lane).value, lane).toBe("");
            // No button to open or close the bar, and nothing to clear yet.
            expect(board.bar(lane)!.querySelector("button"), lane).toBeNull();
            expect(board.button(`Search ${lane}`), lane).toBeNull();
            // Phones hide some headers' parts. The bar is never one of them.
            expect(board.bar(lane)!.parentElement!.className, lane).not.toContain("max-md:hidden");
          }
          expect(document.activeElement).toBe(document.body);
        } finally {
          await board.close();
        }
      }
    });

    it("searches every lane on its own, and keeps Needs you on screen when nothing in it matches", async () => {
      const board = await open([
        queue[0]!,
        named("n1", "needs-you", "Pick a color"),
        named("n2", "needs-you", "Approve the copy"),
        named("w1", "working", "Build the menu"),
        named("w2", "working", "Build the footer"),
        named("r1", "reviewing", "Check the menu"),
        named("r2", "reviewing", "Check the footer"),
      ]);
      try {
        await board.type("Needs you", "copy");
        await board.type("In progress", "footer");
        await board.type("In review", "menu");
        expect(board.cards()).toEqual(["q0", "n2", "w2", "r1"]);

        await board.type("Needs you", "zebra");
        expect(board.cards()).toEqual(["q0", "w2", "r1"]);
        expect(board.count("Needs you")).toBe("0 of 2 tickets match");
        expect(board.tab("Needs you").textContent).toBe("Needs you2");
        expect(board.container.textContent).toContain("No tickets match “zebra”");
      } finally {
        await board.close();
      }
    });

    it("clears from the empty result, the clear button and Escape, and gives the focus back", async () => {
      const board = await open(queue);
      const all = ["q0", "q1", "q2", "q3", "q4"];
      try {
        await board.type("Queue", "zebra");
        expect(board.cards()).toEqual([]);
        expect(board.container.textContent).not.toContain("Queue is empty");
        await board.click(board.text("Clear search")!);
        expect(board.cards()).toEqual(all);
        expect(board.input("Queue").value).toBe("");
        expect(document.activeElement).toBe(board.input("Queue"));

        await board.type("Queue", "login");
        await board.click(board.button("Clear search")!);
        expect(board.cards()).toEqual(all);
        expect(board.input("Queue").value).toBe("");
        expect(document.activeElement).toBe(board.input("Queue"));
        expect(board.button("Clear search")).toBeNull();

        // Spaces find nothing, but there is still something to clear.
        await board.type("Queue", " ");
        expect(board.button("Clear search")).not.toBeNull();

        await board.type("Queue", "login");
        // This Escape ends an unfinished character and leaves the search alone.
        await board.press("Queue", { key: "Escape", isComposing: true });
        expect(board.input("Queue").value).toBe("login");
        // The first Escape is used up by the search. The next one leaves the bar and is passed on.
        expect(await board.press("Queue", { key: "Escape" })).toBe(false);
        expect(board.cards()).toEqual(all);
        expect(board.input("Queue").value).toBe("");
        expect(document.activeElement).toBe(board.input("Queue"));
        expect(await board.press("Queue", { key: "Escape" })).toBe(true);
        expect(document.activeElement).toBe(document.body);
        expect(board.bar("Queue")).not.toBeNull();
      } finally {
        await board.close();
      }
    });

    it("starts without a search on another project or computer", async () => {
      const board = await open(queue);
      const all = ["q0", "q1", "q2", "q3", "q4"];
      try {
        await board.type("Queue", "login");
        expect(board.cards()).toHaveLength(3);
        await board.render(ENV_ID, "proj-2" as ProjectId);
        expect(board.cards()).toEqual(all);
        expect(board.input("Queue").value).toBe("");

        await board.type("Queue", "login");
        await board.render("env-2" as EnvironmentId, "proj-2" as ProjectId);
        expect(board.cards()).toEqual(all);
        expect(board.input("Queue").value).toBe("");
      } finally {
        await board.close();
      }
    });

    it("finds shipped tickets in the closed archive, and closes it again afterwards", async () => {
      const board = await open([
        named("s1", "ready-to-release", "Staged login"),
        named("s2", "ready-to-release", "Staged menu"),
        named("d1", "done", "Shipped login"),
        named("d2", "done", "Shipped footer"),
      ]);
      const archive = () =>
        [...board.container.querySelectorAll("button")].find((entry) =>
          /^Merged archive|of 2 merged$/.test(entry.textContent ?? ""),
        )!;
      try {
        expect(board.cards()).toEqual(["s1", "s2"]);
        await board.type("Staged", "login");
        expect(board.cards()).toEqual(["s1", "d1"]);
        expect(board.count("Staged")).toBe("2 of 4 tickets match");
        expect(archive().textContent).toBe("1 of 2 merged");
        expect(archive().disabled).toBe(true);

        // Only a shipped ticket matches: no word about an empty lane above it.
        await board.type("Staged", "footer");
        expect(board.cards()).toEqual(["d2"]);
        expect(board.container.textContent).not.toMatch(/Nothing staged|No tickets match/);

        await board.type("Staged", "");
        expect(board.cards()).toEqual(["s1", "s2"]);
        expect(archive().textContent).toBe("Merged archive (2)View");
      } finally {
        await board.close();
      }
    });

    it("offers no drag handle in a searched queue, and moves by the whole queue's order", async () => {
      const board = await open(queue);
      const menu = async (title: string) => {
        await board.click(board.button(`Reorder or move ${title}`)!);
        return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      };
      const labels = (entries: ReadonlyArray<HTMLElement>) =>
        entries.map((entry) => entry.textContent);
      try {
        expect(board.button("Reorder Login")).not.toBeNull();
        await board.type("Queue", "login");
        for (const title of ["Login", "Fix the login redirect", "Dark mode colors"]) {
          expect(board.button(`Reorder ${title}`), title).toBeNull();
        }
        // "Login" is first in the results but last in the queue.
        const entries = await menu("Login");
        expect(labels(entries)).toEqual(["Move to top", "Move to bottom", "Start now"]);
        expect(entries.map((entry) => entry.hasAttribute("data-disabled"))).toEqual([
          false,
          true,
          false,
        ]);
        await board.click(entries[0]!);
        expect(fixture.moveItem.mock.lastCall?.[0]).toMatchObject({
          input: { itemId: "q4", beforeItemId: "q0" },
        });

        await board.type("Queue", "");
        expect(board.button("Reorder Login")).not.toBeNull();
        expect(labels(await menu("Rename the header"))).toContain("Move down");
      } finally {
        await board.close();
      }
    });

    it("redraws neither the board nor cards that stay while typing in a lane of 300", async () => {
      const board = await open(
        Array.from({ length: 300 }, (_, index) =>
          named(`t${index}`, "queued", `Ticket ${index} ${index % 3 ? "header" : "footer"}`, {
            position: index,
          }),
        ),
      );
      try {
        // Only the cards near the screen are mounted, so the count tells what the search found.
        expect(board.cards()).toEqual(Array.from({ length: 20 }, (_, index) => `t${index}`));
        await board.type("Queue", "f");
        const footers = Array.from({ length: 20 }, (_, index) => `t${index * 3}`);
        expect(board.count("Queue")).toBe("100 of 300 tickets match");
        expect(board.cards()).toEqual(footers);
        fixture.boardRedraws = 0;
        fixture.redrawnCards.length = 0;
        for (const text of ["fo", "foo", "foot", "footer"]) await board.type("Queue", text);
        expect(board.count("Queue")).toBe("100 of 300 tickets match");
        expect(board.cards()).toEqual(footers);
        expect(board.marked("t0")).toEqual(["footer"]);
        expect(fixture.boardRedraws).toBe(0);
        expect(fixture.redrawnCards).toEqual([]);

        await board.type("Queue", "");
        expect(board.cards()).toEqual(Array.from({ length: 20 }, (_, index) => `t${index}`));
        expect(fixture.boardRedraws).toBe(0);
      } finally {
        await board.close();
      }
    });

    it("keeps a steer note being written through every search, until it is given up", async () => {
      const board = await open(
        Array.from({ length: 60 }, (_, index) =>
          named(`t${index}`, "queued", index === 45 ? "Needle" : `Ticket ${index}`, {
            position: index,
          }),
        ),
      );
      const note = () =>
        board.container.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="Steering instruction for Needle"]',
        );
      try {
        await board.type("Queue", "needle");
        expect(board.cards()).toEqual(["t45"]);
        await board.click(board.button("Steer Needle")!);
        const write = (text: string) =>
          act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
              note(),
              text,
            );
            note()!.dispatchEvent(new Event("input", { bubbles: true }));
          });
        await write("Use the new colors");
        await board.type("Queue", "");
        // Back in its own place, far below the mounted cards, between its two neighbours.
        expect(board.cards()).toEqual([
          ...Array.from({ length: 20 }, (_, index) => `t${index}`),
          "t44",
          "t45",
          "t46",
        ]);
        expect(note()?.value).toBe("Use the new colors");

        // A search that finds other tickets lists them first and does not count this one.
        await board.type("Queue", "ticket 59");
        expect(board.cards()).toEqual(["t59", "t45"]);
        expect(board.count("Queue")).toBe("1 of 60 tickets match");
        expect(note()?.value).toBe("Use the new colors");

        // Emptying the note doesn't take the card away from under the cursor. Closing it does.
        await write("");
        expect(board.cards()).toEqual(["t59", "t45"]);
        await board.click(board.text("Cancel")!);
        expect(board.cards()).toEqual(["t59"]);
      } finally {
        await board.close();
      }
    });

    describe("while selecting several tickets", () => {
      const card = (id: string) => document.getElementById(`vibe-item-card-${id}`)!;
      const bulkBar = () => document.querySelector<HTMLElement>("[data-vibe-bulk-bar]");
      const selectedCount = () => bulkBar()?.querySelector('[role="status"]')?.textContent;
      const selected = () =>
        [...document.querySelectorAll('[role="checkbox"][aria-checked="true"]')].map((entry) =>
          entry.id.slice("vibe-item-card-".length),
        );
      const click = (id: string, shiftKey = false) =>
        act(async () => {
          card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey }));
        });

      it("selects, counts and deletes only what the search found", async () => {
        fixture.deleteItem.mockReset();
        fixture.deleteItem.mockResolvedValue({ _tag: "Success" });
        const board = await open(queue);
        try {
          await board.click(board.button("Select tickets in Queue")!);
          await board.type("Queue", "login");
          await board.click(board.text("Select all")!);
          expect(selected()).toEqual(["q4", "q1", "q2"]);
          expect(selectedCount()).toBe("3 selected");
          expect(board.text("Select all")!.disabled).toBe(true);

          // What the next search hides is dropped, and does not come back with the full lane.
          await board.type("Queue", "login redirect");
          expect(selectedCount()).toBe("1 selected");
          await board.type("Queue", "");
          expect(board.cards()).toHaveLength(5);
          expect(selected()).toEqual(["q1"]);
          expect(board.text("Select all")!.disabled).toBe(false);

          await board.type("Queue", "login");
          await board.click(board.text("Select all")!);
          await board.click(board.text("Delete…")!);
          await act(async () =>
            [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')]
              .find((button) => button.textContent === "Delete 3 tickets")!
              .click(),
          );
          expect(
            fixture.deleteItem.mock.calls
              .map(([args]) => (args as { input: { itemId: string } }).input.itemId)
              .toSorted(),
          ).toEqual(["q1", "q2", "q4"]);
        } finally {
          await board.close();
        }
      });

      it("takes a Shift-click range in the order on screen", async () => {
        const board = await open([
          ...queue,
          named("n1", "needs-you", "Old login menu"),
          named("n2", "needs-you", "Footer"),
          named("n3", "needs-you", "Login"),
          named("c1", "needs-you", "Login page", {
            attention: {
              kind: "reviewer-edit-cancelled",
              message: "Cancelled.",
              at: "2026-12-10T11:00:00.000Z",
            },
          }),
          named("c2", "needs-you", "Cancelled login", {
            attention: {
              kind: "reviewer-edit-cancelled",
              message: "Cancelled.",
              at: "2026-12-10T11:00:00.000Z",
            },
          }),
        ]);
        try {
          await board.type("Queue", "login");
          await board.click(board.button("Select tickets in Queue")!);
          // In the queue itself, q2 and q3 are between these two.
          await click("q4");
          await click("q1", true);
          expect(selected()).toEqual(["q4", "q1"]);

          await board.type("Needs you", "login");
          await board.click(board.button("Select tickets in Needs you")!);
          await click("n1");
          await click("c1", true);
          expect(selected()).toEqual(["n1", "c1"]);
          await board.click(board.text("Select all")!);
          expect(selected()).toEqual(["n3", "n1", "c1", "c2"]);
        } finally {
          await board.close();
        }
      });

      it("keeps selecting when nothing matches, and never lets a card be dragged", async () => {
        const board = await open(queue);
        const grips = () =>
          board.container.querySelectorAll(
            '[aria-label^="Reorder "]:not([aria-label^="Reorder or move "])',
          ).length;
        try {
          await board.click(board.button("Select tickets in Queue")!);
          await board.type("Queue", "zebra");
          expect(board.cards()).toEqual([]);
          expect(selectedCount()).toBe("0 selected");
          expect(board.text("Select all")!.disabled).toBe(true);
          await board.type("Queue", "login");
          expect(board.cards()).toEqual(["q4", "q1", "q2"]);
          expect(grips()).toBe(0);
          await board.click(board.text("Done")!);
          expect(bulkBar()).toBeNull();
          expect(grips()).toBe(0);
          await board.type("Queue", "");
          expect(grips()).toBe(5);
        } finally {
          await board.close();
        }
      });

      it("leaves a ticket that is only there for its steer note out of Select all", async () => {
        const board = await open(queue);
        try {
          await board.click(board.button("Steer Speed up the board")!);
          await board.type("Queue", "login");
          expect(board.cards()).toEqual(["q4", "q1", "q2", "q3"]);
          await board.click(board.button("Select tickets in Queue")!);
          await board.click(board.text("Select all")!);
          expect(selected()).toEqual(["q4", "q1", "q2"]);
          expect(board.text("Select all")!.disabled).toBe(true);
          // It is on screen, so it can still be picked by hand.
          await click("q3");
          expect(selected()).toEqual(["q4", "q1", "q2", "q3"]);
        } finally {
          await board.close();
        }
      });

      it("redraws the board only when the search hides a selected ticket", async () => {
        const board = await open(queue);
        try {
          await board.click(board.button("Select tickets in Queue")!);
          await click("q1");
          fixture.boardRedraws = 0;
          for (const text of ["l", "lo", "login"]) await board.type("Queue", text);
          expect(selected()).toEqual(["q1"]);
          expect(fixture.boardRedraws).toBe(0);
          await board.type("Queue", "dark");
          expect(selectedCount()).toBe("0 selected");
          expect(fixture.boardRedraws).toBeGreaterThan(0);
        } finally {
          await board.close();
        }
      });
    });

    it("starts a new search at the top of the lane", async () => {
      const board = await open(queue);
      const lane = () => board.bar("Queue")!.parentElement!.nextElementSibling!;
      try {
        await board.type("Queue", "login");
        lane().scrollTop = 200;
        await board.type("Queue", "login r");
        expect(lane().scrollTop).toBe(0);
      } finally {
        await board.close();
      }
    });

    it("keeps a search going while the board updates", async () => {
      const board = await open(queue);
      try {
        await board.type("Queue", "login");
        fixture.boardResult = AsyncResult.success({
          ...board.snapshot,
          items: [
            ...board.snapshot.items.map((item) =>
              item.itemId === "q1" ? { ...item, title: "Fix the redirect" } : item,
            ),
            named("q5", "queued", "Login on phones", { position: 5 }),
          ],
        });
        await board.render();
        expect(board.cards()).toEqual(["q4", "q5", "q2"]);
        expect(board.count("Queue")).toBe("3 of 6 tickets match");
        expect(board.input("Queue").value).toBe("login");
      } finally {
        await board.close();
      }
    });

    defineTest.runIf(inBrowser)(
      "lets a card be dragged to another place only while the queue is not searched",
      async () => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(1280, 800);
        const board = await open(queue);
        const pointer = await createPointer();
        const card = (id: string) => board.container.querySelector(`#vibe-item-card-${id}`)!;
        /** Where the drag handle is, or was before the search took it away. */
        const grip = (id: string) => {
          const box = card(id).getBoundingClientRect();
          return { x: box.left - 14, y: box.top + 12 };
        };
        try {
          await pointer.drag(centerOf(board.button("Reorder Login")!), grip("q0"));
          await vi.waitFor(() =>
            expect(fixture.moveItem.mock.lastCall?.[0]).toMatchObject({
              input: { itemId: "q4", beforeItemId: "q0" },
            }),
          );

          fixture.moveItem.mockClear();
          await board.type("Queue", "login");
          expect(board.cards()).toEqual(["q4", "q1", "q2"]);
          await pointer.drag(centerOf(card("q2")), centerOf(card("q4")));
          await pointer.drag(grip("q2"), grip("q4"));
          await settle(100);
          expect(fixture.moveItem).not.toHaveBeenCalled();
        } finally {
          await board.close();
        }
      },
    );

    defineTest.runIf(inBrowser)(
      "fits every lane's search on phones and in narrow columns, with compact controls",
      async () => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        const long = "Unbreakable".repeat(10);
        const lanes = [
          ["Queue", "Queue"],
          ["Needs you", "Needs you"],
          ["In progress", "In progress"],
          ["In review", "In review"],
          ["Staged", "Staged"],
        ] as const;
        const board = await open([
          ...queue,
          named("n1", "needs-you", "Pick a login color"),
          named("w1", "working", "Build the login menu"),
          named("r1", "reviewing", "Check the login menu"),
          named("s1", "ready-to-release", "Staged login"),
          ...Array.from({ length: 120 }, (_, index) =>
            named(`d${index}`, "done", `Login ${index}`),
          ),
        ]);
        const inside = (element: Element, outer: DOMRect) => {
          const box = element.getBoundingClientRect();
          expect(box.width).toBeGreaterThan(0);
          expect(box.left).toBeGreaterThanOrEqual(outer.left - 0.5);
          expect(box.right).toBeLessThanOrEqual(outer.right + 0.5);
          return box;
        };
        try {
          for (const width of [1920, 1280, 768, 430, 375, 320]) {
            const phone = width < 768;
            await act(async () => page.viewport(width, 760));
            await board.render();
            let barTop: number | undefined;
            for (const [tab, lane] of lanes) {
              if (phone) await board.click(board.tab(tab));
              const at = `${lane} at ${width}`;
              const element = board.bar(lane)!;
              // On a small desktop the board scrolls sideways.
              element.scrollIntoView({ block: "nearest", inline: "nearest" });
              const header = element.parentElement!.getBoundingClientRect();
              const before = inside(element, header);
              expect(before.height, at).toBe(28);
              // The same place in every lane: side by side, or when changing tabs on a phone.
              barTop ??= before.top;
              expect(before.top, at).toBeCloseTo(barTop, 1);
              // Beside it are only a phone's Select button, or nothing at all.
              const select = phone
                ? element.parentElement!.querySelector('[id^="vibe-bulk-toggle-"]')
                : null;
              const left = select ? select.getBoundingClientRect().right + 8 : header.left;
              expect(before.left - left, at).toBeLessThanOrEqual(select ? 0.5 : 15);
              expect(header.right - before.right, at).toBeLessThanOrEqual(15);
              // Without controls of its own, a phone's lane shows the bar and nothing else.
              if (phone && !["Queue", "Staged"].includes(lane)) {
                expect(header.height, at).toBeLessThanOrEqual(41);
              }
              const input = board.input(lane);
              const icon = element.querySelector("svg")!;
              // A tap on the icon lands in the input.
              const { x, y } = centerOf(icon);
              expect(document.elementFromPoint(x, y), at).toBe(input);

              await board.type(lane, "login");
              const bar = inside(element, header);
              // Typing changes nothing but the inside of the bar.
              expect([bar.top, bar.width, bar.height], at).toEqual([
                before.top,
                before.width,
                before.height,
              ]);
              const middle = bar.top + bar.height / 2;
              for (const part of element.children) {
                expect(Math.abs(centerOf(part).y - middle), at).toBeLessThanOrEqual(1);
              }
              const inputBox = inside(input, bar);
              expect(inputBox.width).toBeGreaterThan(60);
              const inputStyle = getComputedStyle(input);
              const computedFontSize = parseFloat(inputStyle.fontSize);
              const effectiveFontSize =
                computedFontSize * (inputBox.height / parseFloat(inputStyle.height));
              // iOS zooms in on anything smaller than 16px, while rendered text stays ~12px.
              if (phone) expect(computedFontSize, at).toBe(16);
              expect(effectiveFontSize, at).toBeCloseTo(12, 1);
              const clearButton = inside(board.button("Clear search")!, bar);
              expect(clearButton.height).toBeLessThanOrEqual(24);
              expect(clearButton.width).toBeLessThanOrEqual(24);
              inside(board.bar(lane)!.querySelector('[role="status"]')!, bar);
              expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
              if (lane === "Staged") {
                const archived = [...board.container.querySelectorAll("button .truncate")].find(
                  (entry) => entry.textContent === "120 of 120 merged",
                )!;
                expect(archived.scrollWidth).toBeLessThanOrEqual(archived.clientWidth);
              }

              await board.type(lane, long);
              const clear = board.text("Clear search")!;
              inside(clear, header);
              expect(clear.getBoundingClientRect().height).toBeLessThanOrEqual(32);
              expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
              await board.type(lane, "");
            }
          }
        } finally {
          await board.close();
        }
      },
    );
  });

  describe("selecting several tickets", () => {
    const failure = (message: string) => ({
      _tag: "Failure",
      cause: Cause.fail(new Error(message)),
    });
    const queue = (count: number, fields: (index: number) => Partial<VibeItem> = () => ({})) =>
      Array.from({ length: count }, (_, index) => ({
        ...makeItem(`q${index}`, "queued"),
        position: index,
        ...fields(index),
      }));
    const tags = (...values: ReadonlyArray<string>) => values as ReadonlyArray<VibeTag>;

    beforeEach(() => {
      for (const command of [fixture.updateItem, fixture.requeueItem, fixture.deleteItem]) {
        command.mockReset();
        command.mockResolvedValue({ _tag: "Success" });
      }
      fixture.previewItemReset.mockClear();
      fixture.resetItem.mockClear();
    });

    async function openBoard(items: ReadonlyArray<VibeItem>, options: object = {}) {
      const show = (next: ReadonlyArray<VibeItem>) => {
        fixture.boardResult = AsyncResult.success({
          ...makeSnapshot({ items: next, usesWorktrees: true }),
          ...options,
        });
      };
      show(items);
      const toasts = vi.spyOn(toastManager, "add");
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const board = renderBoard(container);
      await board.render();

      const buttonIn = (scope: ParentNode, label: string) =>
        [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label,
        );
      const press = (element: HTMLElement | undefined, init: MouseEventInit = {}) => {
        expect(element).toBeDefined();
        return act(async () => {
          element!.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true, ...init }),
          );
        });
      };
      const toggle = (lane: string) =>
        document.getElementById(`vibe-bulk-toggle-${lane}`) as HTMLButtonElement | null;
      const bar = () => container.querySelector<HTMLElement>("[data-vibe-bulk-bar]");
      const card = (itemId: string) =>
        document.getElementById(`vibe-item-card-${itemId}`) as HTMLButtonElement;
      const ui = {
        container,
        toasts,
        render: board.render,
        buttonIn,
        press,
        toggle,
        bar,
        card,
        update: async (next: ReadonlyArray<VibeItem>) => {
          show(next);
          await board.render();
        },
        select: async (lane: string, ...itemIds: ReadonlyArray<string>) => {
          await press(toggle(lane)!);
          for (const itemId of itemIds) await press(card(itemId));
        },
        selected: () =>
          [
            ...container.querySelectorAll<HTMLElement>('[role="checkbox"][aria-checked="true"]'),
          ].map((entry) => entry.id.replace("vibe-item-card-", "")),
        count: () => bar()?.querySelector('[role="status"]')?.textContent,
        inBar: (label: string) => press(buttonIn(bar()!, label)),
        /** Opens one of the bar's menus and picks an entry. */
        pick: async (menu: string, entry: string) => {
          await press(buttonIn(bar()!, menu));
          await press(
            [
              ...document.querySelectorAll<HTMLElement>(
                '[role="menuitem"], [role="menuitemradio"]',
              ),
            ].find((option) => option.textContent?.trim() === entry),
          );
        },
        escape: (target: EventTarget = document.body) =>
          act(async () => {
            target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }),
        close: async () => {
          await board.unmount();
          container.remove();
        },
      };
      return ui;
    }

    const inputs = (command: { readonly mock: { readonly calls: ReadonlyArray<unknown[]> } }) =>
      command.mock.calls.map(([args]) => (args as { readonly input: unknown }).input);

    it("starts and ends in the Queue, Needs you and Staged headers, and only there", async () => {
      const ui = await openBoard([
        ...queue(2),
        makeItem("w", "working"),
        makeItem("r", "reviewing"),
        {
          ...makeItem("n", "needs-you"),
          attention: { kind: "no-submit", message: "Stopped.", at: "2026-12-10T11:00:00.000Z" },
        },
        makeItem("s", "ready-to-release"),
      ]);
      try {
        expect(ui.container.querySelectorAll('[id^="vibe-bulk-toggle-"]')).toHaveLength(3);
        for (const [lane, itemId] of [
          ["queue", "q0"],
          ["needs-you", "n"],
          ["done", "s"],
        ] as const) {
          expect(ui.toggle(lane)!.getAttribute("aria-pressed")).toBe("false");
          await ui.press(ui.toggle(lane)!);
          expect(ui.toggle(lane)!.getAttribute("aria-pressed")).toBe("true");
          expect(ui.bar()!.dataset.vibeBulkBar).toBe(lane);
          // Only this lane's cards have a checkbox, in front of everything else in the card.
          const boxes = [...ui.container.querySelectorAll('[data-slot="vibe-card-bulk-checkbox"]')];
          expect(boxes).toHaveLength(lane === "queue" ? 2 : 1);
          expect(boxes.every((box) => box.parentElement!.firstElementChild === box)).toBe(true);
          await ui.press(ui.card(itemId));
          expect(ui.selected()).toEqual([itemId]);
        }

        await ui.press(ui.toggle("done")!);
        expect(ui.bar()).toBeNull();
        expect(ui.container.querySelector('[role="checkbox"]')).toBeNull();

        // Done leaves too, and starting again starts with nothing selected.
        await ui.select("queue", "q1");
        await ui.inBar("Done");
        expect(ui.bar()).toBeNull();
        expect(document.activeElement).toBe(ui.toggle("queue"));
        await ui.press(ui.toggle("queue")!);
        expect(ui.count()).toBe("0 selected");

        // Outside select mode a card opens its details again.
        await ui.inBar("Done");
        await ui.press(ui.card("q0"));
        expect(document.querySelector('[aria-label="Item details"]')?.textContent).toBe("Item q0");
      } finally {
        await ui.close();
      }
    });

    it("has no Select button in an empty lane", async () => {
      const ui = await openBoard([makeItem("w", "working")]);
      try {
        expect(ui.toggle("queue")).toBeNull();
        expect(ui.toggle("done")).toBeNull();
      } finally {
        await ui.close();
      }
    });

    it("turns the whole card into the checkbox and stops dragging and card actions", async () => {
      const ui = await openBoard(queue(2));
      const cardRoot = () => ui.card("q0").closest<HTMLElement>(".group")!;
      try {
        expect(cardRoot().querySelector('[aria-label^="Reorder or move"]')).not.toBeNull();
        await ui.select("queue", "q0");
        expect(ui.card("q0").getAttribute("aria-label")).toBe("Select Item q0");
        expect(document.querySelector('[aria-label="Item details"]')).toBeNull();
        expect(
          cardRoot().querySelector(
            '[aria-label^="Reorder or move"], [aria-roledescription="sortable"]',
          ),
        ).toBeNull();
        expect(
          cardRoot().querySelector('[data-slot="vibe-card-footer"]')!.hasAttribute("inert"),
        ).toBe(true);
        await ui.press(ui.card("q0"));
        expect(ui.selected()).toEqual([]);
      } finally {
        await ui.close();
      }
    });

    it("selects all 45 tickets of a lane that mounts only some, a range, and clears them", async () => {
      const items = queue(45);
      const ui = await openBoard(items);
      try {
        await ui.press(ui.toggle("queue")!);
        await ui.inBar("Select all");
        expect(ui.count()).toBe("45 selected");
        expect(ui.selected()).toEqual(items.slice(0, 20).map((item) => item.itemId));
        expect(ui.buttonIn(ui.bar()!, "Select all")!.disabled).toBe(true);
        await ui.inBar("Clear");
        expect(ui.count()).toBe("0 selected");

        await ui.press(ui.card("q3"));
        await ui.press(ui.card("q18"), { shiftKey: true });
        expect(ui.count()).toBe("16 selected");
        await ui.press(ui.card("q12"), { shiftKey: true });
        expect(ui.count()).toBe("9 selected");
        expect(ui.selected().at(-1)).toBe("q11");

        // A board update keeps the selection, and drops only tickets that left the lane.
        await ui.update(
          items.map((item) => (item.itemId === "q5" ? { ...item, status: "working" } : item)),
        );
        expect(ui.count()).toBe("8 selected");
        await ui.update(items);
        expect(ui.selected()).not.toContain("q5");
      } finally {
        await ui.close();
      }
    });

    it("redraws only the card that was toggled", async () => {
      const ui = await openBoard(queue(30));
      try {
        await ui.press(ui.toggle("queue")!);
        fixture.redrawnCards.length = 0;
        await ui.press(ui.card("q4"));
        expect(new Set(fixture.redrawnCards)).toEqual(new Set(["q4"]));
      } finally {
        await ui.close();
      }
    });

    it("selects only what a filter shows, and forgets what it hides", async () => {
      const ui = await openBoard(
        queue(4, (index) => ({ priority: index % 2 === 0 ? "high" : "low" })),
      );
      const filter = async (label: string) => {
        const drawer = ui.container.querySelector('[data-slot="vibe-tag-filter-drawer"]')!;
        await ui.press(
          [...drawer.querySelectorAll<HTMLElement>("button[aria-pressed]")].find((button) =>
            button.textContent?.includes(label),
          ),
        );
      };
      try {
        await ui.press(
          ui.container.querySelector<HTMLElement>('[data-testid="vibe-board-filter-toggle"]')!,
        );
        await ui.press(ui.toggle("queue")!);
        await ui.inBar("Select all");
        await filter("High");
        expect(ui.selected()).toEqual(["q0", "q2"]);
        await filter("High");
        // The two that were hidden are not selected behind the person's back.
        expect(ui.count()).toBe("2 selected");

        await filter("Low");
        await ui.inBar("Select all");
        await ui.inBar("Delete…");
        await ui.press(
          ui.buttonIn(document.querySelector('[role="alertdialog"]')!, "Delete 2 tickets"),
        );
        expect(inputs(fixture.deleteItem)).toEqual([{ itemId: "q1" }, { itemId: "q3" }]);
      } finally {
        await ui.close();
      }
    });

    it("starts over when another board opens", async () => {
      const ui = await openBoard(queue(2));
      try {
        await ui.select("queue", "q0");
        await ui.render("env-2" as EnvironmentId);
        expect(ui.bar()).toBeNull();
        await ui.render();
        expect(ui.bar()).toBeNull();
      } finally {
        await ui.close();
      }
    });

    it("ends when a phone shows another lane", async () => {
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) =>
        query === "(max-width: 767px)"
          ? {
              ...matchMedia(query),
              matches: true,
              addEventListener: () => {},
              removeEventListener: () => {},
            }
          : matchMedia(query),
      );
      const ui = await openBoard([...queue(2), makeItem("s", "ready-to-release")]);
      const lane = (label: string) =>
        [
          ...ui.container.querySelectorAll<HTMLElement>(
            '[aria-label="Board columns"] [role="tab"]',
          ),
        ].find((tab) => tab.firstElementChild?.textContent === label);
      try {
        await ui.press(lane("Queue"));
        await ui.select("queue", "q0");
        expect(ui.count()).toBe("1 selected");
        await ui.press(lane("Staged"));
        expect(ui.bar()).toBeNull();
        await ui.press(lane("Queue"));
        expect(ui.bar()).toBeNull();
      } finally {
        await ui.close();
      }
    });

    it("ends with Escape, but not from a text field or an open menu", async () => {
      const ui = await openBoard(queue(2));
      const input = document.createElement("input");
      document.body.append(input);
      try {
        await ui.select("queue", "q0");
        await ui.escape(input);
        expect(ui.count()).toBe("1 selected");
        // Leaving the lane's empty search bar is a step of its own.
        const search = ui.container.querySelector<HTMLElement>(
          '[aria-label="Search Queue"] input',
        )!;
        search.focus();
        await ui.escape(search);
        expect(document.activeElement).toBe(document.body);
        expect(ui.count()).toBe("1 selected");
        await ui.press(ui.buttonIn(ui.bar()!, "Priority"));
        await ui.escape(document.querySelector('[role="menu"]')!);
        expect(ui.count()).toBe("1 selected");
        await ui.escape();
        expect(ui.bar()).toBeNull();
      } finally {
        input.remove();
        await ui.close();
      }
    });

    it("sets priority, type and Fast mode, and sends nothing for tickets that already match", async () => {
      const ui = await openBoard(queue(3, (index) => (index === 0 ? { priority: "high" } : {})));
      try {
        await ui.select("queue", "q0", "q1", "q2");
        await ui.pick("Priority", "High");
        expect(inputs(fixture.updateItem)).toEqual([
          { itemId: "q1", priority: "high" },
          { itemId: "q2", priority: "high" },
        ]);
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({ type: "success", title: "Priority set on 3 tickets" }),
        );
        // Edits keep the selection for the next one.
        expect(ui.count()).toBe("3 selected");

        fixture.updateItem.mockClear();
        await ui.pick("Type", "Bug");
        expect(inputs(fixture.updateItem)).toHaveLength(3);
        expect(inputs(fixture.updateItem)[0]).toEqual({ itemId: "q0", itemType: "bug" });

        fixture.updateItem.mockClear();
        await ui.pick("Fast mode", "Fast");
        expect(inputs(fixture.updateItem)[2]).toEqual({ itemId: "q2", fastMode: true });

        fixture.updateItem.mockClear();
        await ui.pick("Allocation", "Goes first");
        expect(inputs(fixture.updateItem)).toEqual(
          ["q0", "q1", "q2"].map((itemId) => ({ itemId, priorityResourceAllocation: true })),
        );
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({
            title: "Priority resource allocation turned on for 3 tickets",
          }),
        );

        fixture.updateItem.mockClear();
        await ui.pick("Skip review", "Skip review (straight to Staged)");
        expect(inputs(fixture.updateItem)).toEqual(
          ["q0", "q1", "q2"].map((itemId) => ({ itemId, skipReview: true })),
        );
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({
            title: "Skip review turned on for 3 tickets",
          }),
        );
      } finally {
        await ui.close();
      }
    });

    it("adds and removes tags without touching each ticket's other tags", async () => {
      const ui = await openBoard(
        queue(2, (index) => ({ tags: [...tags(...(index === 0 ? ["ui", "old"] : ["old"]))] })),
      );
      try {
        await ui.select("queue", "q0", "q1");
        await ui.inBar("Tags…");
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        const pill = (label: string) =>
          [...dialog.querySelectorAll<HTMLElement>('[role="checkbox"]')].find(
            (entry) => entry.textContent === label,
          )!;
        expect(pill("ui").getAttribute("aria-checked")).toBe("mixed");
        expect(pill("old").getAttribute("aria-checked")).toBe("true");
        expect(ui.buttonIn(dialog, "Apply to 2 tickets")!.disabled).toBe(true);
        await ui.press(pill("ui"));
        await ui.press(pill("old"));
        expect(dialog.textContent).toContain("Adds ui. Removes old.");
        await ui.press(ui.buttonIn(dialog, "Apply to 2 tickets"));
        expect(inputs(fixture.updateItem)).toEqual([
          { itemId: "q0", tags: ["ui"] },
          { itemId: "q1", tags: ["ui"] },
        ]);
      } finally {
        await ui.close();
      }
    });

    it("pauses, resumes and clears schedules on the tickets that have one, and sets one on all", async () => {
      const schedule = {
        kind: "once",
        timezone: "UTC",
        runAt: "2026-12-11T09:00:00.000Z",
        enabled: true,
      } as const;
      const ui = await openBoard(queue(3, (index) => (index < 2 ? { schedule } : {})));
      try {
        await ui.select("queue", "q0", "q1", "q2");
        await ui.pick("Schedule", "Pause 2 of 3");
        expect(inputs(fixture.updateItem)).toEqual([
          { itemId: "q0", schedule: { ...schedule, enabled: false } },
          { itemId: "q1", schedule: { ...schedule, enabled: false } },
        ]);
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({
            title: "Schedule paused on 2 tickets",
            description: "1 ticket left as it was.",
          }),
        );
        fixture.updateItem.mockClear();
        await ui.pick("Schedule", "Clear 2 of 3");
        expect(inputs(fixture.updateItem)).toEqual([
          { itemId: "q0", schedule: null },
          { itemId: "q1", schedule: null },
        ]);
        fixture.updateItem.mockClear();
        await ui.pick("Schedule", "Set…");
        await ui.press(ui.buttonIn(document.querySelector('[role="dialog"]')!, "Set schedule"));
        expect(inputs(fixture.updateItem)).toEqual(
          ["q0", "q1", "q2"].map((itemId) => ({
            itemId,
            schedule: expect.objectContaining({ kind: "once" }),
          })),
        );
      } finally {
        await ui.close();
      }
    });

    it("moves the selected tickets together, in queue order, past tickets a filter hides", async () => {
      const ui = await openBoard(queue(5));
      try {
        await ui.select("queue", "q4", "q2");
        await ui.pick("Move", "To top");
        expect(inputs(fixture.moveItem)).toEqual([
          { itemId: "q2", beforeItemId: "q0" },
          { itemId: "q4", beforeItemId: "q0" },
        ]);
        fixture.moveItem.mockClear();
        await ui.pick("Move", "To bottom");
        expect(inputs(fixture.moveItem)).toEqual([{ itemId: "q2", beforeItemId: "q4" }]);
      } finally {
        await ui.close();
      }
    });

    it("deletes only after a confirmation that names the tickets, then leaves select mode", async () => {
      const ui = await openBoard(
        queue(3, (index) =>
          index === 1
            ? { workspaceKind: "worktree", worktreePath: "/Users/me/acme-q1", branch: "vibe/q1" }
            : {},
        ),
      );
      const confirm = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
      try {
        await ui.select("queue", "q0", "q1");
        await ui.inBar("Delete…");
        expect(confirm()!.textContent).toContain("Delete 2 tickets?");
        expect(confirm()!.textContent).toContain("Item q1");
        expect(confirm()!.textContent).not.toContain("Item q2");
        expect(confirm()!.textContent).toContain("1 worktree and its branch are removed too");
        await ui.press(ui.buttonIn(confirm()!, "Cancel"));
        expect(fixture.deleteItem).not.toHaveBeenCalled();
        expect(ui.count()).toBe("2 selected");

        await ui.inBar("Delete…");
        await ui.press(ui.buttonIn(confirm()!, "Delete 2 tickets"));
        expect(inputs(fixture.deleteItem)).toEqual([{ itemId: "q0" }, { itemId: "q1" }]);
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({ type: "success", title: "Deleted 2 tickets" }),
        );
        expect(ui.bar()).toBeNull();
      } finally {
        await ui.close();
      }
    });

    it("shows progress, keeps failed tickets selected with the reason, and can try them again", async () => {
      const ui = await openBoard(queue(3));
      let release = () => {};
      const waiting = new Promise<void>((resolve) => (release = resolve));
      fixture.deleteItem.mockImplementation(async (args) => {
        const { itemId } = (args as { readonly input: { readonly itemId: string } }).input;
        if (itemId === "q0") return { _tag: "Success" };
        await waiting;
        return itemId === "q1" ? failure("An agent just started on it.") : { _tag: "Success" };
      });
      const confirmDelete = async (label: string) => {
        await ui.inBar("Delete…");
        await ui.press(ui.buttonIn(document.querySelector('[role="alertdialog"]')!, label));
      };
      try {
        await ui.select("queue", "q0", "q1", "q2");
        await confirmDelete("Delete 3 tickets");
        expect(ui.count()).toBe("Deleting 1 of 3…");
        expect(ui.bar()!.getAttribute("aria-busy")).toBe("true");
        expect(ui.buttonIn(ui.bar()!, "Done")!.disabled).toBe(true);
        expect(ui.toggle("queue")!.disabled).toBe(true);
        // Nothing can be toggled, or left with Escape, while it runs.
        await ui.press(ui.card("q2"));
        await ui.escape();
        expect(ui.selected()).toContain("q2");

        await act(async () => release());
        expect(ui.selected()).toEqual(["q1"]);
        const failed = ui.container.querySelector('[data-slot="vibe-bulk-failures"]')!;
        expect(failed.textContent).toContain("1 ticket failed and is still selected");
        expect(failed.textContent).toContain("Item q1: An agent just started on it.");
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({
            type: "error",
            title: "1 of 3 tickets failed",
            description: expect.stringContaining("Deleted 2 tickets."),
          }),
        );

        fixture.deleteItem.mockReset();
        fixture.deleteItem.mockResolvedValue({ _tag: "Success" });
        await confirmDelete("Delete 1 ticket");
        expect(inputs(fixture.deleteItem)).toEqual([{ itemId: "q1" }]);
        expect(ui.bar()).toBeNull();
      } finally {
        await ui.close();
      }
    });

    it("gives the tickets in Needs you allocation, and requeues only the ones that can go back", async () => {
      const paused = (itemId: string, kind: "no-submit" | "owner-question") =>
        ({
          ...makeItem(itemId, "needs-you"),
          attention: { kind, message: "Stopped.", at: "2026-12-10T11:00:00.000Z" },
        }) as VibeItem;
      const ui = await openBoard([
        paused("a", "no-submit"),
        paused("b", "owner-question"),
        paused("c", "no-submit"),
      ]);
      try {
        await ui.press(ui.toggle("needs-you")!);
        await ui.inBar("Select all");
        await ui.pick("Allocation", "Goes first");
        expect(inputs(fixture.updateItem)).toEqual(
          ["a", "b", "c"].map((itemId) => ({ itemId, priorityResourceAllocation: true })),
        );
        await ui.inBar("Requeue 2 of 3");
        expect(inputs(fixture.requeueItem)).toEqual([{ itemId: "a" }, { itemId: "c" }]);
        expect(ui.toasts).toHaveBeenLastCalledWith(
          expect.objectContaining({ description: "1 ticket left as it was." }),
        );
        expect(ui.bar()).toBeNull();
      } finally {
        await ui.close();
      }
    });

    describe("tickets that ran out of usage", () => {
      const PAUSED_AT = "2026-12-10T11:00:00.000Z";
      const account = (id: string) => ProviderInstanceId.make(id);
      const models = (...slugs: ReadonlyArray<string>) =>
        slugs.map((slug) => ({
          slug,
          name: `${slug[0]!.toUpperCase()}${slug.slice(1)}`,
          isCustom: false,
          capabilities: null,
        }));
      const claudeUsage = (utilization: number, reportedAt = PAUSED_AT) => ({
        accountUsage: { rate_limits: { five_hour: { utilization, resets_at: null } } },
        accountUsageReportedAt: reportedAt,
      });
      const provider = (id: string, driver: string, fields: object = {}) =>
        ({
          instanceId: account(id),
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: PAUSED_AT,
          models: models("opus", "sonnet"),
          slashCommands: [],
          skills: [],
          ...fields,
        }) as unknown as ServerProvider;
      const opus = (id: string): ModelSelection => ({ instanceId: account(id), model: "opus" });
      const paused = (
        itemId: string,
        role: NonNullable<VibeItem["usagePause"]>["role"],
        fields: Partial<VibeItem> = {},
      ): VibeItem => ({
        ...makeItem(itemId, "needs-you"),
        builderModelSelection: null,
        reviewerModelSelection: null,
        advisorModelSelection: null,
        releaseModelSelection: null,
        attention: { kind: "usage-limit", message: "Out of usage.", at: PAUSED_AT },
        usagePause: { role, instanceId: account("claudeAgent"), model: "opus" },
        ...fields,
      });
      const sent = () => inputs(fixture.switchPausedModel);
      const switchTo = (itemId: string, id: string) => ({
        itemId,
        attentionAt: PAUSED_AT,
        modelSelection: opus(id),
      });
      const board = { ...makeSnapshot({ builder: opus("claudeAgent") }).board };

      beforeEach(() => {
        fixture.switchPausedModel.mockReset();
        fixture.switchPausedModel.mockResolvedValue({ _tag: "Success" });
        fixture.updateBoard.mockClear();
        fixture.retryItem.mockClear();
        fixture.configs = new Map([
          [
            ENV_ID,
            {
              providers: [
                provider("claudeAgent", "claudeAgent", claudeUsage(100)),
                provider("claude_2", "claudeAgent", {
                  displayName: "Claude 2",
                  ...claudeUsage(30),
                }),
                provider("claude_3", "claudeAgent", { displayName: "Claude me@example.com" }),
              ],
              environment: { label: "Studio Mac" },
              vibeSwitchPausedModel: true,
            },
          ],
        ]);
      });

      async function openPaused(items: ReadonlyArray<VibeItem>) {
        const ui = await openBoard(items, { board });
        const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
        const options = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        const openField = (caption: string) =>
          ui.press(
            [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
              button.textContent?.startsWith(caption),
            ),
          );
        return {
          ...ui,
          dialog,
          options,
          openField,
          switchButton: (itemId: string) =>
            ui.container.querySelector<HTMLButtonElement>(
              `[data-testid="vibe-item-switch-model-${itemId}"]`,
            ),
          choose: async (caption: string, name: string) => {
            await openField(caption);
            await ui.press(options().find((option) => option.textContent?.startsWith(name)));
          },
          /** Picks one of the "Use it for" choices by the start of its label. */
          useFor: (label: string) =>
            ui.press(
              [...dialog()!.querySelectorAll("label")]
                .find((entry) => entry.textContent?.startsWith(label))
                ?.querySelector<HTMLElement>('[role="radio"]') ?? undefined,
            ),
          confirm: (label: string) => ui.press(ui.buttonIn(dialog()!, label)),
        };
      }

      it("switches the role a card stopped on in one step, for that ticket only", async () => {
        const ui = await openPaused([paused("a", "reviewer"), paused("b", "builder")]);
        try {
          expect(ui.card("a").textContent).toContain("The Reviewer is out of usage");
          await ui.press(ui.switchButton("a")!);
          expect(ui.dialog()!.textContent).toContain(
            "The Reviewer of Item a ran out of usage on Claude.",
          );
          // Nothing is picked yet, so there is nothing to confirm by accident.
          expect(ui.buttonIn(ui.dialog()!, "Switch and go on")!.disabled).toBe(true);

          await ui.openField("Provider");
          expect(ui.options().map((option) => option.textContent)).toEqual([
            "Claude 270% left",
            expect.stringMatching(/Usage unknown$/u),
            "ClaudeOut of usage",
          ]);
          expect(document.body.textContent).not.toContain("me@example.com");
          await ui.press(ui.options()[0]);
          await ui.confirm("Switch and go on");

          expect(sent()).toEqual([switchTo("a", "claude_2")]);
          for (const other of [fixture.updateItem, fixture.updateBoard, fixture.retryItem]) {
            expect(other).not.toHaveBeenCalled();
          }
          expect(ui.dialog()).toBeNull();
          expect(ui.toasts).toHaveBeenLastCalledWith(
            expect.objectContaining({
              type: "success",
              title: "Switched 1 ticket to Claude 2 · Opus",
            }),
          );
        } finally {
          await ui.close();
        }
      });

      it("warns before it uses a model that is known to be out of usage", async () => {
        const ui = await openPaused([paused("a", "builder")]);
        try {
          await ui.press(ui.switchButton("a")!);
          await ui.choose("Provider", "Claude 2");
          await ui.choose("Provider", "ClaudeOut");
          await ui.openField("Model");
          expect(
            ui
              .options()
              .map((option) => [
                option.textContent,
                option.getAttribute("aria-disabled") === "true",
              ]),
          ).toEqual([
            ["OpusOut of usage", false],
            ["SonnetOut of usage", true],
          ]);
          await ui.press(ui.options()[0]);
          // Back on what ran out: that changes nothing, so it cannot be sent at all.
          expect(ui.dialog()!.textContent).toContain("This is what ran out of usage.");
          expect(ui.buttonIn(ui.dialog()!, "Switch and go on")!.disabled).toBe(true);

          const config = fixture.configs.get(ENV_ID)!;
          fixture.configs = new Map([
            [
              ENV_ID,
              {
                ...config,
                providers: config.providers.map((entry) =>
                  entry.instanceId === "claude_2" ? { ...entry, ...claudeUsage(100) } : entry,
                ),
              },
            ],
          ]);
          await ui.render();
          await ui.choose("Provider", "Claude 2Out");
          expect(ui.dialog()!.textContent).toContain("so work on it would stop again");
          await ui.confirm("Switch and go on anyway");
          expect(sent()).toEqual([switchTo("a", "claude_2")]);
        } finally {
          await ui.close();
        }
      });

      it("switches every ticket that stopped on that account, and says which one it could not", async () => {
        const items = [
          paused("a", "builder"),
          paused("b", "reviewer", { reviewerModelSelection: opus("claudeAgent") }),
          paused("c", "release"),
          paused("other", "builder", {
            usagePause: { role: "builder", instanceId: account("claude_3"), model: "opus" },
          }),
        ];
        const ui = await openPaused(items);
        fixture.switchPausedModel.mockImplementation(async (args) =>
          (args as { readonly input: VibeItem }).input.itemId === "b"
            ? failure("This ticket already went on, so nothing was switched.")
            : { _tag: "Success" },
        );
        try {
          await ui.press(ui.switchButton("a")!);
          await ui.choose("Provider", "Claude 2");
          await ui.useFor("All 3 tickets out of usage on Claude");
          expect(
            [...ui.dialog()!.querySelectorAll('[aria-label="Tickets"] li')].map(
              (entry) => entry.textContent,
            ),
          ).toEqual(["Item a", "Item b", "Item c"]);
          await ui.confirm("Switch 3 tickets");
          // Each one goes to the front of the queue, so the first ticket is sent last.
          expect(sent()).toEqual(["c", "b", "a"].map((itemId) => switchTo(itemId, "claude_2")));

          await ui.update([items[1]!, items[3]!]);
          const alert = ui.dialog()!.querySelector('[role="alert"]')!;
          expect(alert.textContent).toContain("1 of 3 tickets not switched");
          expect(alert.textContent).toContain(
            "Item b: This ticket already went on, so nothing was switched.",
          );
          fixture.switchPausedModel.mockReset();
          fixture.switchPausedModel.mockResolvedValue({ _tag: "Success" });
          await ui.confirm("Switch and go on");
          expect(sent()).toEqual([switchTo("b", "claude_2")]);
          expect(ui.dialog()).toBeNull();
        } finally {
          await ui.close();
        }
      });

      it("changes the board's setting only when that is picked, and not for a ticket with its own", async () => {
        const ui = await openPaused([
          paused("a", "release"),
          paused("own", "release", { releaseModelSelection: opus("claudeAgent") }),
        ]);
        fixture.updateBoard.mockResolvedValueOnce({
          _tag: "Failure",
          cause: Cause.fail(new Error("The board is being saved.")),
        });
        const boardChoice = () =>
          [...ui.dialog()!.querySelectorAll("label")]
            .find((entry) => entry.textContent?.startsWith("The board's Merge Agent setting"))!
            .querySelector('[role="radio"]')!;
        try {
          await ui.press(ui.switchButton("own")!);
          expect(boardChoice().getAttribute("aria-disabled")).toBe("true");
          expect(ui.dialog()!.textContent).toContain("This ticket has its own Merge Agent model");
          await ui.confirm("Cancel");

          await ui.press(ui.switchButton("a")!);
          await ui.choose("Provider", "Claude 2");
          await ui.useFor("The board's Merge Agent setting");
          await ui.confirm("Switch the board");
          expect(ui.dialog()!.querySelector('[role="alert"]')!.textContent).toBe(
            "The board is being saved.",
          );
          await ui.confirm("Switch the board");
          expect(inputs(fixture.updateBoard)).toEqual(
            Array.from({ length: 2 }, () => ({
              projectId: PROJECT_ID,
              releaseModelSelection: opus("claude_2"),
            })),
          );
          expect(sent()).toEqual([]);
          expect(ui.dialog()).toBeNull();
        } finally {
          await ui.close();
        }
      });

      it("switches the selected ones from the bulk bar, each on the role it stopped on", async () => {
        const items = [
          paused("a", "builder"),
          paused("b", "advisor", { advisorModelSelection: opus("claudeAgent") }),
          {
            ...makeItem("asks", "needs-you"),
            attention: { kind: "owner-question" as const, message: "Which one?", at: PAUSED_AT },
          },
          paused("c", "release"),
          paused("left", "builder"),
        ];
        const ui = await openPaused(items);
        fixture.switchPausedModel.mockImplementation(async (args) =>
          (args as { readonly input: VibeItem }).input.itemId === "c"
            ? failure("This board is paused. Resume the board, then switch the model.")
            : { _tag: "Success" },
        );
        try {
          await ui.select("needs-you", "a", "b", "asks", "c");
          await ui.inBar("Switch model or account 3 of 4…");
          expect(ui.dialog()!.textContent).toContain(
            "Out of usage: 1 Builder, 1 Advisor, and 1 Merge Agent.",
          );
          expect(ui.dialog()!.textContent).toContain(
            "1 ticket of your selection is not out of usage and stays as it is.",
          );
          await ui.choose("Provider", "Claude 2");
          await ui.confirm("Switch 3 tickets");
          expect(sent()).toEqual(["c", "b", "a"].map((itemId) => switchTo(itemId, "claude_2")));
          expect(ui.selected()).toEqual(["c"]);
          expect(
            ui.container.querySelector('[data-slot="vibe-bulk-failures"]')!.textContent,
          ).toContain("Item c: This board is paused. Resume the board, then switch the model.");
          expect(ui.toasts).toHaveBeenLastCalledWith(
            expect.objectContaining({
              title: "1 of 3 tickets failed",
              description: expect.stringContaining("Switched 2 tickets to Claude 2 · Opus."),
            }),
          );
        } finally {
          await ui.close();
        }
      });

      it("offers no switch on a server that cannot do it", async () => {
        const { vibeSwitchPausedModel: _, ...older } = fixture.configs.get(ENV_ID)!;
        fixture.configs = new Map([[ENV_ID, older]]);
        const {
          usagePause: _pause,
          releaseModelSelection: _model,
          ...item
        } = paused("a", "builder");
        const ui = await openPaused([item]);
        try {
          expect(ui.switchButton("a")).toBeNull();
          expect(ui.buttonIn(ui.container, "Retry Item a")).toBeDefined();
          await ui.select("needs-you", "a");
          expect(ui.bar()!.textContent).not.toContain("Switch model");
        } finally {
          await ui.close();
        }
      });

      defineTest.runIf(inBrowser).each([
        [320, 700],
        [375, 812],
        [430, 932],
        [1280, 800],
      ])(
        "fits the card's button, the dialog, the bulk form and the role rows at %i px",
        async (width, height) => {
          const { page, userEvent } = await import("vite-plus/test/browser");
          await import("../../index.css");
          await page.viewport(width, height);
          const root = document.documentElement;
          const hadDark = root.classList.contains("dark");
          root.classList.add("no-transitions");
          const phone = width < 768;
          const long = "Keep the weekly export running when the connection drops halfway";
          const items = [
            paused("a", "reviewer", { title: long }),
            paused("b", "builder", { title: "Add a dark theme to the invoices" }),
            paused("c", "release", { title: "Rename the save button" }),
          ];
          const shot = async (scene: string) => {
            if (import.meta.env.VITE_CAPTURE_SWITCH !== "1") return;
            for (const theme of ["light", "dark"]) {
              root.classList.toggle("dark", theme === "dark");
              await settle(50);
              await page.screenshot({
                path: `../../../../../.solla-cache/switch-model/${scene}-${width}-${theme}.png`,
              });
            }
            root.classList.remove("dark");
          };
          /** Every control is whole and inside `area`, and nothing scrolls sideways. */
          const expectFits = (area: HTMLElement) => {
            const frame = box(area);
            expect(frame.left).toBeGreaterThanOrEqual(0);
            expect(frame.right).toBeLessThanOrEqual(width);
            expect(area.scrollWidth).toBeLessThanOrEqual(area.clientWidth);
            for (const control of area.querySelectorAll<HTMLElement>("button, label")) {
              if (!isVisible(control)) continue;
              expect(box(control).left).toBeGreaterThanOrEqual(frame.left);
              expect(box(control).right).toBeLessThanOrEqual(frame.right);
              // The tallest are the pickers: a caption over a value, with nothing added to them.
              if (control.matches("button")) expect(box(control).height).toBeLessThan(45);
            }
            expect(root.scrollWidth).toBeLessThanOrEqual(width);
          };
          const ui = await openPaused(items);
          try {
            if (phone) {
              await ui.press(
                [...ui.container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
                  (tab) => tab.firstElementChild?.textContent === "Needs you",
                ),
              );
            }
            const open = ui.switchButton("a")!;
            const card = ui.card("a").closest<HTMLElement>(".group")!;
            expect(open.textContent).toBe("Switch model");
            expect(box(open).height).toBeLessThanOrEqual(28);
            expect(isHit(open)).toBe(true);
            expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
            expect(root.scrollWidth).toBeLessThanOrEqual(width);
            await shot("card");

            // By keyboard: open it, look at the accounts, leave, and be back where it started.
            open.focus();
            await act(async () => userEvent.keyboard("{Enter}"));
            const popup = () =>
              document.querySelector<HTMLElement>('[data-testid="vibe-switch-model-dialog"]')!;
            await vi.waitFor(() => expect(popup()).not.toBeNull());
            await settle(50);
            expect(popup().contains(document.activeElement)).toBe(true);
            await ui.openField("Provider");
            await settle(50);
            const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
            expect(box(menu).left).toBeGreaterThanOrEqual(0);
            expect(box(menu).right).toBeLessThanOrEqual(width);
            await shot("accounts");
            await ui.press(ui.options()[0]);
            await ui.useFor("All 3 tickets out of usage on Claude");
            await settle(50);
            expectFits(popup());
            await shot("dialog");

            fixture.switchPausedModel.mockImplementation(async (args) =>
              (args as { readonly input: VibeItem }).input.itemId === "b"
                ? failure("This ticket already went on, so nothing was switched.")
                : { _tag: "Success" },
            );
            await ui.confirm("Switch 3 tickets");
            await vi.waitFor(() => expect(popup().querySelector('[role="alert"]')).not.toBeNull());
            expectFits(popup());
            await shot("dialog-failure");
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() => expect(popup()).toBeNull());
            await vi.waitFor(() => expect(document.activeElement).toBe(ui.switchButton("a")));

            const chip = card.querySelector<HTMLElement>('[data-slot="vibe-ticket-model-chip"]')!;
            await ui.press(chip);
            const editor = () =>
              document.querySelector<HTMLElement>('[data-slot="vibe-ticket-role-models-editor"]')!;
            await vi.waitFor(() => expect(editor()).not.toBeNull());
            await settle(50);
            expect(editor().querySelector('[data-role="release"]')).not.toBeNull();
            expectFits(editor());
            await shot("roles");
            await act(async () => userEvent.keyboard("{Escape}"));
            await vi.waitFor(() => expect(editor()).toBeNull());

            await ui.select("needs-you", "a", "b", "c");
            const inBar = ui.buttonIn(ui.bar()!, "Switch model or account…")!;
            expect(isHit(inBar)).toBe(true);
            expect(box(inBar).height).toBeLessThanOrEqual(28);
            await shot("bulk-bar");
            await ui.press(inBar);
            await ui.choose("Provider", "Claude 2");
            await settle(50);
            expectFits(ui.dialog()!);
            await shot("bulk-form");
          } finally {
            root.classList.toggle("dark", hadDark);
            await ui.close();
          }
        },
      );
    });

    it("resets after checking each worktree, and says which one cannot be reset", async () => {
      const ui = await openBoard(
        queue(3, (index) =>
          index < 2
            ? {
                workspaceKind: "worktree",
                worktreePath: `/Users/me/acme-q${index}`,
                branch: `vibe/q${index}`,
              }
            : {},
        ),
      );
      const usual = fixture.previewItemReset.getMockImplementation()!;
      fixture.previewItemReset.mockImplementation((async (args: unknown) => {
        const preview = await usual(args);
        const { itemId } = (args as { readonly input: { readonly itemId: string } }).input;
        return itemId === "q1"
          ? { ...preview, value: { ...preview.value, refusal: "Its checkout is in use." } }
          : {
              ...preview,
              value: {
                ...preview.value,
                uncommittedFiles: 2,
                unmergedCommits: 1,
                unsavedWorkNote:
                  "Contains another Git repository (vendor), whose files and history will also be deleted.",
              },
            };
      }) as unknown as typeof usual);
      try {
        await ui.select("queue", "q0", "q1", "q2");
        await ui.inBar("Reset 2 of 3…");
        const confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(confirm.textContent).toContain("Reset 1 ticket?");
        expect(confirm.textContent).toContain(
          "2 uncommitted files and 1 unmerged commit will be deleted for good.",
        );
        expect(confirm.textContent).toContain(
          "Item q0: Contains another Git repository (vendor), whose files and history will also be deleted.",
        );
        expect(confirm.textContent).not.toContain("hidden copy");
        expect(confirm.querySelector('[role="checkbox"]')).toBeNull();
        expect(confirm.textContent).toContain("Item q1: Its checkout is in use.");
        expect(fixture.resetItem).not.toHaveBeenCalled();
        await ui.press(ui.buttonIn(confirm, "Reset 1 ticket"));
        expect(inputs(fixture.resetItem)).toEqual([{ itemId: "q0" }]);
      } finally {
        fixture.previewItemReset.mockImplementation(usual);
        await ui.close();
      }
    });

    it("totals bulk reset honestly across shared, unknown and unmeasured worktrees and reports freed space", async () => {
      const GB = 1024 ** 3;
      const ui = await openBoard(
        queue(3, (index) => ({
          workspaceKind: "worktree",
          worktreePath: `/Users/me/acme-q${index}`,
          branch: `vibe/q${index}`,
        })),
      );
      const usualPreview = fixture.previewItemReset.getMockImplementation()!;
      const usualReset = fixture.resetItem.getMockImplementation()!;
      fixture.previewItemReset.mockImplementation((async (args: unknown) => {
        const preview = await usualPreview(args);
        const { itemId } = (args as { readonly input: { readonly itemId: string } }).input;
        if (itemId === "q0")
          return {
            ...preview,
            value: { ...preview.value, worktreeBytes: 75 * GB, worktreePrivateBytes: 11 * GB },
          };
        if (itemId === "q1")
          return { ...preview, value: { ...preview.value, worktreeBytes: 25 * GB } };
        return { ...preview, value: { ...preview.value, worktreeBytes: null } };
      }) as unknown as typeof usualPreview);
      fixture.resetItem.mockImplementation((async (args: unknown) => {
        const result = await usualReset(args);
        const { itemId } = (args as { readonly input: { readonly itemId: string } }).input;
        if (itemId === "q0") return { ...result, value: { ...result.value, freedBytes: 8 * GB } };
        if (itemId === "q1") return { ...result, value: { ...result.value, freedBytes: 3 * GB } };
        return result;
      }) as unknown as typeof usualReset);
      try {
        await ui.select("queue", "q0", "q1", "q2");
        await ui.inBar("Reset…");
        const confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(confirm.textContent).toContain("3 worktrees and their branches are removed.");
        expect(confirm.textContent).toContain("This frees at least 11 GB.");
        expect(confirm.textContent).toContain(
          "The measured folders are 100 GB together, and some of that may be shared with other copies.",
        );
        expect(confirm.textContent).toContain("1 size isn't known yet.");
        await ui.press(ui.buttonIn(confirm, "Reset 3 tickets"));
        expect(ui.toasts).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "success",
            title: "Reset 3 tickets",
            description: "About 11 GB of disk space came back.",
          }),
        );
      } finally {
        fixture.previewItemReset.mockImplementation(usualPreview);
        fixture.resetItem.mockImplementation(usualReset);
        await ui.close();
      }
    });

    /** Long titles, tags and a worktree, so cards and headers are as full as they get. */
    const fullQueue = (count: number) =>
      queue(count, (index) => ({
        title: `Keep the import running when ticket ${index} loses its connection halfway`,
        priority: index % 2 === 0 ? "high" : "low",
        itemType: "bug",
        tags: [...tags("ui", "imports")],
        workspaceKind: "worktree",
        worktreePath: `/Users/me/acme-q${index}`,
        branch: `vibe/q${index}`,
      }));
    const box = (element: Element) => element.getBoundingClientRect();
    const isVisible = (element: Element) => box(element).width > 0;
    /** Every visible one is inside `within`, painted on top at its centre, and clear of the others. */
    const expectClear = (elements: ReadonlyArray<Element>, within: DOMRect) => {
      const boxes = elements.map(box).filter((rect) => rect.width > 0);
      expect(boxes.length).toBeGreaterThan(0);
      for (const [index, rect] of boxes.entries()) {
        const label = elements[index]!.textContent ?? "";
        expect(rect.left, label).toBeGreaterThanOrEqual(within.left - 0.5);
        expect(rect.right, label).toBeLessThanOrEqual(within.right + 0.5);
        for (const other of boxes.slice(index + 1)) {
          const x = Math.min(rect.right, other.right) - Math.max(rect.left, other.left);
          const y = Math.min(rect.bottom, other.bottom) - Math.max(rect.top, other.top);
          expect(Math.min(x, y), label).toBeLessThanOrEqual(0.5);
        }
      }
    };
    const isHit = (element: Element) => {
      const { x, y } = centerOf(element);
      return element.contains(document.elementFromPoint(x, y));
    };

    defineTest.runIf(inBrowser).each([320, 390, 430])(
      "keeps the button, bar and cards compact and reachable at %i px",
      async (width) => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(width, 780);
        const pointer = await createPointer();
        const ui = await openBoard(fullQueue(12));
        try {
          const header = ui.container.querySelector('[data-slot="vibe-queue-column-header"]')!;
          const toggle = ui.toggle("queue")!;
          const controls = () => [...header.querySelectorAll("button")].filter(isVisible);
          const headerHeight = box(header).height;
          // The search bar, and the lane's own controls under it.
          expect(headerHeight).toBeLessThanOrEqual(72);
          expect(controls()[0]).toBe(toggle);
          expect(box(toggle).left - box(header).left).toBeLessThanOrEqual(16);
          expect(box(toggle).height).toBeLessThanOrEqual(24);
          expectClear(controls(), box(header));

          const firstTop = box(ui.card("q0")).top;
          // The browser sends a tap's click a moment after the finger lifts.
          await pointer.tap(centerOf(toggle));
          await vi.waitFor(() => expect(ui.bar()).not.toBeNull());
          expect(box(header).height).toBe(headerHeight);
          const bar = ui.bar()!;
          const emptyHeight = box(bar).height;
          expect(emptyHeight).toBeLessThanOrEqual(72);

          // Taps on the title, on a resting button and on the card's own padding all select it.
          const cardRoot = (itemId: string) => ui.card(itemId).closest<HTMLElement>(".group")!;
          await pointer.tap(centerOf(ui.card("q0")));
          await vi.waitFor(() => expect(ui.selected()).toEqual(["q0"]));
          const footer = box(cardRoot("q1").querySelector('[data-slot="vibe-card-footer"]')!);
          await pointer.tap({ x: footer.left + 24, y: footer.top + footer.height / 2 });
          await vi.waitFor(() => expect(ui.selected()).toEqual(["q0", "q1"]));
          const edge = box(cardRoot("q1"));
          for (const [point, selected] of [
            [{ x: edge.right - 5, y: edge.bottom - 5 }, ["q0"]],
            [{ x: edge.left + 5, y: edge.top + 5 }, ["q0", "q1"]],
          ] as const) {
            await pointer.tap(point);
            await vi.waitFor(() => expect(ui.selected()).toEqual(selected));
          }
          // The first selected ticket does not push the list away under the finger.
          expect(box(bar).height).toBeCloseTo(emptyHeight, 0);
          expect(box(ui.card("q0")).top - firstTop).toBeCloseTo(emptyHeight, 0);
          for (const itemId of ["q0", "q2"]) {
            const root = cardRoot(itemId);
            const checkbox = box(root.querySelector('[data-slot="vibe-card-bulk-checkbox"]')!);
            expect(checkbox.right).toBeLessThanOrEqual(box(ui.card(itemId)).left);
            expect(checkbox.left - box(root).left).toBeLessThanOrEqual(20);
          }

          // One row of actions that only scrolls sideways, and gets to the last one.
          const actions = bar.querySelector<HTMLElement>('[data-slot="vibe-bulk-actions"]')!;
          const buttons = [...actions.querySelectorAll("button")];
          expect(new Set(buttons.map((button) => Math.round(box(button).top))).size).toBe(1);
          expect(getComputedStyle(actions).overflowY).toBe("hidden");
          expect(actions.scrollHeight).toBeLessThanOrEqual(actions.clientHeight);
          expect(actions.scrollWidth).toBeGreaterThan(actions.clientWidth);
          expect(isHit(buttons[0]!)).toBe(true);
          actions.scrollLeft = actions.scrollWidth;
          expect(buttons.at(-1)!.textContent).toBe("Delete…");
          expect(isHit(buttons.at(-1)!)).toBe(true);
          const summary = [...bar.firstElementChild!.children];
          expectClear(summary, box(bar));
          expect(new Set(summary.map((entry) => Math.round(centerOf(entry).y))).size).toBe(1);
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

          // Scrolled down the lane, the bar stays on top and still takes taps.
          const scrollport = ui.container.querySelector<HTMLElement>(boardScrollportSelector)!;
          await act(async () => {
            scrollport.scrollTop = scrollport.scrollHeight;
          });
          await settle(50);
          expect(scrollport.scrollTop).toBeGreaterThan(300);
          expect(ui.count()).toBe("2 selected");
          expect(box(bar).top).toBeCloseTo(box(scrollport).top, 0);
          const selectAll = ui.buttonIn(bar, "Select all")!;
          expect(isHit(selectAll)).toBe(true);
          await pointer.tap(centerOf(selectAll));
          await vi.waitFor(() => expect(ui.count()).toBe("12 selected"));
          await pointer.tap(centerOf(ui.buttonIn(bar, "Done")!));
          await vi.waitFor(() => expect(ui.bar()).toBeNull());
        } finally {
          await ui.close();
        }
      },
    );

    defineTest.runIf(inBrowser).each([320, 390])(
      "keeps the bar of Needs you on top of the scrolled lane at %i px",
      async (width) => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(width, 700);
        const pointer = await createPointer();
        const ui = await openBoard(
          Array.from({ length: 12 }, (_, index) => ({
            ...makeItem(`n${index}`, "needs-you"),
            title: `Keep the import running when ticket ${index} loses its connection halfway`,
            attention: {
              kind: "no-submit",
              message: "The builder stopped before handing in its work.",
              at: "2026-12-10T11:00:00.000Z",
            },
          })),
        );
        try {
          await ui.press(
            [...ui.container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
              (tab) => tab.firstElementChild?.textContent === "Needs you",
            ),
          );
          const toggle = ui.toggle("needs-you")!;
          const header = toggle.parentElement!.parentElement!;
          expect(box(header).height).toBeLessThanOrEqual(41);
          expect(box(toggle).left - box(header).left).toBeLessThanOrEqual(16);
          await pointer.tap(centerOf(toggle));
          await vi.waitFor(() => expect(ui.bar()).not.toBeNull());
          await pointer.tap(centerOf(ui.card("n0")));
          await vi.waitFor(() => expect(ui.count()).toBe("1 selected"));

          const scrollport = ui.container.querySelector<HTMLElement>(boardScrollportSelector)!;
          await act(async () => {
            scrollport.scrollTop = scrollport.scrollHeight;
          });
          await settle(50);
          expect(scrollport.scrollTop).toBeGreaterThan(300);
          const bar = ui.bar()!;
          expect(box(bar).top).toBeCloseTo(box(scrollport).top, 0);
          expect(ui.count()).toBe("1 selected");
          await pointer.tap(centerOf(ui.card("n11")));
          await vi.waitFor(() => expect(ui.selected()).toEqual(["n0", "n11"]));
          const requeue = ui.buttonIn(bar, "Requeue")!;
          expect(isHit(requeue)).toBe(true);
          await pointer.tap(centerOf(requeue));
          await vi.waitFor(() => expect(fixture.requeueItem).toHaveBeenCalledTimes(2));
        } finally {
          await ui.close();
        }
      },
    );

    defineTest.runIf(inBrowser).each([320, 375, 390])(
      "keeps the Queue and Staged controls on one row under the search in their longest form at %i px",
      async (width) => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(width, 780);
        const board = {
          ...makeSnapshot({ autoDequeue: false, autoDequeueResumesAt: null }).board,
        };
        const ui = await openBoard([...fullQueue(2), makeItem("s", "ready-to-release")], { board });
        try {
          const header = ui.container.querySelector('[data-slot="vibe-queue-column-header"]')!;
          const controls = [...header.querySelectorAll("button")].filter(isVisible);
          expect(
            controls.map((control) => control.textContent || control.getAttribute("aria-label")),
          ).toEqual(["Select", "Manual dequeue", "Until…", "New item"]);
          expectClear(controls, box(header));
          const rows = (elements: ReadonlyArray<Element>) =>
            new Set(elements.map((element) => Math.round(centerOf(element).y))).size;
          const expectRows = ([select, ...own]: ReadonlyArray<Element>, lane: Element) => {
            const search = lane.querySelector('[role="search"]')!;
            expect(rows([select!, search])).toBe(1);
            expect(rows(own)).toBe(1);
            expect(Math.min(...own.map((control) => box(control).top))).toBeGreaterThan(
              box(search).bottom,
            );
          };
          expectRows(controls, header);
          expect(box(header).right - box(controls.at(-1)!).right).toBeCloseTo(12, 0);

          await ui.press(
            [...ui.container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
              (tab) => tab.firstElementChild?.textContent === "Staged",
            ),
          );
          const staged = ui.container.querySelector('[data-slot="vibe-done-column-header"]')!;
          const stagedControls = [...staged.querySelectorAll("button")].filter(isVisible);
          expect(stagedControls[0]).toBe(ui.toggle("done"));
          expect(stagedControls).toHaveLength(4);
          expectClear(stagedControls, box(staged));
          expectRows(stagedControls, staged);
        } finally {
          await ui.close();
        }
      },
    );

    defineTest.runIf(inBrowser)(
      "selects a range that starts on a card scrolled far away",
      async () => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(1440, 860);
        const ui = await openBoard(fullQueue(60));
        try {
          await ui.press(ui.toggle("queue")!);
          await ui.press(ui.card("q1"));
          const body = ui.card("q0").closest<HTMLElement>('[class~="md:overflow-y-auto"]')!;
          await vi.waitFor(async () => {
            body.scrollTop = body.scrollHeight;
            await settle(20);
            expect(ui.card("q59")).not.toBeNull();
          });
          // The cards in the middle of the range are not mounted at either end.
          expect(ui.card("q30")).toBeNull();
          await ui.press(ui.card("q58"), { shiftKey: true });
          expect(ui.count()).toBe("58 selected");
          expect(ui.selected()).not.toContain("q59");
        } finally {
          await ui.close();
        }
      },
    );

    defineTest.runIf(inBrowser).each([
      { width: 1280, height: 760 },
      { width: 1440, height: 1_000 },
    ])(
      "stays at the same tickets when those above are deleted, at $width by $height px",
      async ({ width, height }) => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(width, height);
        const items = fullQueue(200);
        // The server collects the deletions, so they arrive in groups.
        for (const groups of [[11, 23, 7], [41], [41, 60]]) {
          const ui = await openBoard(items);
          try {
            await ui.press(ui.toggle("queue")!);
            await ui.press(ui.card("q0"));
            const body = ui.card("q0").closest<HTMLElement>('[class~="md:overflow-y-auto"]')!;
            const topOf = (itemId: string) => box(ui.card(itemId)).top - box(body).top;
            // Just past the last one to go, so nothing has to move even when all above are gone.
            for (let step = 0; step < 40; step += 1) {
              const distance = ui.card("q41") ? topOf("q41") + 20 : 400;
              if (Math.abs(distance) < 0.5) break;
              body.scrollTop += distance;
              await settle(20);
            }
            expect(topOf("q41")).toBeCloseTo(-20, 0);
            await ui.press(ui.card("q40"), { shiftKey: true });
            expect(ui.count()).toBe("41 selected");
            await ui.inBar("Delete…");
            await ui.press(
              ui.buttonIn(document.querySelector('[role="alertdialog"]')!, "Delete 41 tickets"),
            );
            await settle(20);
            const before = topOf("q41");
            let gone = 0;
            for (const group of groups) {
              gone += group;
              await ui.update(items.slice(gone));
              await settle(20);
              // When it goes as well, the next ticket takes its place.
              const itemId = `q${Math.max(41, gone)}`;
              expect(Math.abs(topOf(itemId) - before), itemId).toBeLessThan(2);
            }
          } finally {
            await ui.close();
          }
        }
      },
    );

    defineTest.runIf(inBrowser).each([1024, 1440])(
      "fits the bar inside each lane on a %i px desktop",
      async (width) => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(width, 860);
        const pointer = await createPointer();
        const ui = await openBoard([
          ...fullQueue(12),
          {
            ...makeItem("n", "needs-you"),
            attention: { kind: "no-submit", message: "Stopped.", at: "2026-12-10T11:00:00.000Z" },
          },
          makeItem("s", "ready-to-release"),
        ]);
        try {
          for (const [lane, itemId] of [
            ["done", "s"],
            ["needs-you", "n"],
            ["queue", "q0"],
          ] as const) {
            const toggle = ui.toggle(lane)!;
            // The lanes do not all fit next to each other here.
            toggle.scrollIntoView({ block: "nearest", inline: "center" });
            const header = toggle.parentElement!.parentElement!;
            expect(header.querySelector("button")).toBe(toggle);
            expect(box(toggle).left - box(header).left).toBeLessThanOrEqual(16);
            const headerHeight = box(header).height;
            await pointer.click(centerOf(toggle));
            expect(box(header).height).toBe(headerHeight);
            await pointer.click(centerOf(ui.card(itemId)));
            expect(ui.selected()).toEqual([itemId]);
            const bar = ui.bar()!;
            expectClear([...bar.querySelectorAll("button")], box(bar));
            for (const button of bar.querySelectorAll("button:not(:disabled)")) {
              expect(isHit(button), button.textContent!).toBe(true);
            }
          }
          // Lane headers without the button line up with the ones that have it.
          const nameTop = (label: string) =>
            box(
              [...ui.container.querySelectorAll("span")].find(
                (span) => span.textContent === label && isVisible(span),
              )!,
            ).top;
          expect(nameTop("In progress")).toBe(nameTop("Queue"));
          expect(nameTop("In progress")).toBe(nameTop("Needs you"));
          // The lane scrolls under the bar.
          const bar = ui.bar()!;
          const top = box(bar).top;
          const body = ui.card("q0").closest<HTMLElement>('[class~="md:overflow-y-auto"]')!;
          body.scrollTop = body.scrollHeight;
          expect(body.scrollTop).toBeGreaterThan(300);
          expect(box(bar).top).toBe(top);
        } finally {
          await ui.close();
        }
      },
    );
  });

  defineTest(
    "clears red deploy alerts and shows the calm fix-merged deploy bar at desktop and 320-430px widths until a newer deploy queues",
    async () => {
      const page = inBrowser ? (await import("vite-plus/test/browser")).page : null;
      if (page) await import("../../index.css");

      const repairedRelease: VibeReleaseHistoryEntry = {
        releaseId: "rel-repaired-1" as VibeReleaseId,
        projectId: PROJECT_ID,
        baseBranch: "main",
        releaseVersion: "v0.1.1234",
        status: "shipped",
        autoApproved: true,
        itemIds: ["item-1" as VibeItemId],
        itemTitles: ["Shipped feature"],
        landedCommits: ["abcdef1234567890"],
        createdAt: "2026-12-27T09:50:00.000Z",
        shippedAt: "2026-12-27T09:51:00.000Z",
        deployStatus: "failed",
        deployThreadId: "vibe-deploy:rel-repaired-1:1" as ThreadId,
        deploySummary: "Build failed",
        deployError: "Build failed",
        deployStartedAt: "2026-12-27T09:51:00.000Z",
        deployCompletedAt: "2026-12-27T09:53:00.000Z",
        deployFailureAcknowledgedAt: null,
        deployFailureRepairedAt: "2026-12-27T10:14:00.000Z",
        deployConfigured: true,
      };

      const snapshotWithRepaired = {
        ...makeSnapshot({
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh"],
          activeDeployCount: 0,
          recentReleases: [repairedRelease],
        }),
        failedDeployCount: 0,
      };
      fixture.boardResult = AsyncResult.success(snapshotWithRepaired);

      const container = document.createElement("div");
      if (page) {
        container.style.height = "100dvh";
      }
      document.body.appendChild(container);
      const { render, unmount } = renderBoard(container);
      try {
        await render();

        const assertNoRedAlertAndCalmBanner = () => {
          // Red alerts are gone from menu dot, desktop Release button, and board status badge.
          const menuDot = container.querySelector(
            '[data-testid="vibe-board-mobile-menu-indicator"]',
          );
          expect(menuDot).toBeNull();
          const desktopRelease = container.querySelector<HTMLButtonElement>(
            '[data-testid="vibe-board-desktop-release-button"]',
          );
          expect(desktopRelease?.textContent).not.toContain("Deploy failed");
          const statusBadge = container.querySelector<HTMLElement>(
            '[data-testid="vibe-board-status-badge"]',
          );
          expect(statusBadge?.getAttribute("data-status-kind")).not.toBe("held");
          expect(statusBadge?.textContent).not.toContain("Board held");

          // Calm fix-merged banner is visible, not rose, and offers the Deploy button.
          const strip = container.querySelector<HTMLElement>(
            '[data-testid="vibe-board-repaired-deploy-banner"]',
          );
          expect(strip).not.toBeNull();
          expect(strip!.className).not.toContain("rose");
          expect(strip!.textContent).toContain("Fix merged. Deploy when you're ready.");
          expect(strip!.textContent).toContain("v0.1.1234");
          expect(strip!.textContent).toContain("deploys current main");
          const deployBtn = strip!.querySelector<HTMLButtonElement>(
            'button[aria-label="Deploy v0.1.1234"]',
          );
          expect(deployBtn).not.toBeNull();
          expect(deployBtn!.className).not.toMatch(/\b(?:min-h-11|h-11|min-w-11|size-11)\b/);
          return { strip: strip!, deployBtn: deployBtn! };
        };

        assertNoRedAlertAndCalmBanner();

        if (page) {
          for (const [width, height] of [
            [1280, 800],
            [320, 760],
            [390, 844],
            [430, 932],
          ] as const) {
            await act(async () => page.viewport(width, height));
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            );
            const { strip, deployBtn } = assertNoRedAlertAndCalmBanner();
            const stripRect = strip.getBoundingClientRect();
            const btnRect = deployBtn.getBoundingClientRect();
            expect(stripRect.width).toBeGreaterThan(0);
            expect(stripRect.height).toBeGreaterThan(0);
            expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth + 1);
            expect(btnRect.width).toBeGreaterThan(0);
            expect(btnRect.right).toBeLessThanOrEqual(stripRect.right + 1);
            if (width <= 430) {
              const mobileStatus = container.querySelector<HTMLElement>(
                '[data-testid="vibe-board-status-light"]',
              );
              expect(mobileStatus?.getAttribute("data-status-kind")).not.toBe("held");
            }
          }
        }

        // Clicking Deploy queues the release and immediately clears the calm bar.
        let resolveDeploy!: (value: { _tag: "Success" }) => void;
        fixture.deployRelease.mockImplementationOnce(
          () =>
            new Promise<{ _tag: "Success" }>((resolve) => {
              resolveDeploy = resolve;
            }),
        );
        const { deployBtn } = assertNoRedAlertAndCalmBanner();
        await act(async () => {
          deployBtn.click();
        });
        expect(fixture.deployRelease).toHaveBeenCalledWith({
          environmentId: ENV_ID,
          input: { releaseId: repairedRelease.releaseId },
        });
        await act(async () => {
          resolveDeploy({ _tag: "Success" });
        });
        expect(
          container.querySelector('[data-testid="vibe-board-repaired-deploy-banner"]'),
        ).toBeNull();

        // Re-rendering with a newer queued deploy of the same target also keeps the calm bar gone.
        fixture.boardResult = AsyncResult.success({
          ...makeSnapshot({
            deployMode: "manual",
            deployWorkflowFiles: ["scripts/deploy.sh"],
            activeDeployCount: 1,
            recentReleases: [
              {
                ...repairedRelease,
                releaseId: "rel-newer-queued" as VibeReleaseId,
                releaseVersion: "v0.1.1235",
                createdAt: "2026-12-27T10:30:00.000Z",
                shippedAt: "2026-12-27T10:30:00.000Z",
                deployStatus: "queued",
                deployError: null,
                deployCompletedAt: null,
                deployFailureRepairedAt: null,
              },
              { ...repairedRelease, blockedByNewerDeploy: true },
            ],
          }),
          failedDeployCount: 0,
        });
        await render();
        expect(
          container.querySelector('[data-testid="vibe-board-repaired-deploy-banner"]'),
        ).toBeNull();
      } finally {
        await unmount();
        container.remove();
      }
    },
  );

  describe("right-clicking a card's drag handle", () => {
    const REPOSITORY_ROOT = "/Users/me/acme";
    const setupBoard = async ({
      items,
      reviews = [],
      autoDequeue = false,
      maxConcurrentAgents = 2,
    }: {
      readonly items: ReadonlyArray<VibeItem>;
      readonly reviews?: ReadonlyArray<VibeReview>;
      readonly autoDequeue?: boolean;
      readonly maxConcurrentAgents?: number;
    }) => {
      fixture.configs = new Map([
        [
          ENV_ID,
          {
            providers: [],
            environment: { label: "Studio Mac" },
            vibeMergeAfter: true,
            vibeContainedIn: true,
            vibeMergeGroups: true,
            vibeMergeAnyway: true,
          },
        ],
      ]);
      fixture.boardResult = AsyncResult.success(
        makeSnapshot({
          usesWorktrees: true,
          repositoryRoot: REPOSITORY_ROOT,
          autoDequeue,
          maxConcurrentAgents,
          items,
          reviews,
        }),
      );
      fixture.moveItem.mockClear();
      fixture.startItem.mockClear();
      const container = document.createElement("div");
      container.style.height = "100dvh";
      document.body.append(container);
      const onAncestorContextMenu = vi.fn();
      const root = createRoot(container);
      const render = async () => {
        await act(async () => {
          fixture.publishProjectThreads();
          root.render(
            <div className="h-full" onContextMenu={onAncestorContextMenu}>
              <AppAtomRegistryProvider>
                <TooltipProvider>
                  <SidebarProvider className="h-full">
                    <VibeBoardPage environmentId={ENV_ID} projectId={PROJECT_ID} />
                  </SidebarProvider>
                </TooltipProvider>
              </AppAtomRegistryProvider>
            </div>,
          );
        });
      };
      await render();
      return {
        container,
        render,
        onAncestorContextMenu,
        close: async () => {
          await act(async () => root.unmount());
          container.remove();
        },
      };
    };

    const readOpenMenuSnapshot = () => {
      const popup = document.querySelector<HTMLElement>('[role="menu"]');
      if (!popup) return null;
      const nodes = Array.from(
        popup.querySelectorAll<HTMLElement>('[role="menuitem"], [role="separator"]'),
      );
      return nodes.map((node) =>
        node.getAttribute("role") === "separator"
          ? { kind: "separator" as const }
          : {
              kind: "item" as const,
              label: node.textContent ?? "",
              disabled:
                node.getAttribute("aria-disabled") === "true" || node.hasAttribute("data-disabled"),
              hasIcon: node.querySelector("svg") !== null,
            },
      );
    };

    const dispatchContextMenu = async (target: HTMLElement) => {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 40,
        clientY: 40,
      });
      await act(async () => {
        target.dispatchEvent(event);
      });
      return event;
    };

    it("suppresses native context menu, matches mobile actions + merge actions, runs actions without opening details, and preserves mobile tap", async () => {
      const first: VibeItem = {
        ...makeItem("q-first", "queued"),
        title: "First queued task",
        position: 1,
        workspaceKind: "worktree",
      };
      const second: VibeItem = {
        ...makeItem("q-second", "queued"),
        title: "Second queued task",
        position: 2,
        workspaceKind: "worktree",
      };
      const board = await setupBoard({ items: [first, second] });
      try {
        const dragHandle = board.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Reorder Second queued task"]',
        );
        const mobileTrigger = board.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Reorder or move Second queued task"]',
        );
        expect(dragHandle).not.toBeNull();
        expect(mobileTrigger).not.toBeNull();
        expect(dragHandle!.getAttribute("aria-haspopup")).toBe("menu");
        expect(dragHandle!.getAttribute("aria-expanded")).toBe("false");

        // Capture mobile tap menu structure first.
        await act(async () => {
          mobileTrigger!.click();
        });
        const mobileSnapshot = readOpenMenuSnapshot();
        expect(mobileSnapshot).not.toBeNull();
        const mobileLabels = mobileSnapshot!
          .filter((entry) => entry.kind === "item")
          .map((entry) => entry.label);
        expect(mobileLabels).toEqual([
          "Move to top",
          "Move up",
          "Move down",
          "Move to bottom",
          "Start now",
          "Merge after…",
          "Contained in…",
          "Merge together…",
        ]);
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();

        // Right-click the desktop drag handle -> prevents default, stops propagation,
        // does not open item details, and shows the exact same items, disabled states,
        // icons, and separators as mobile.
        const event = await dispatchContextMenu(dragHandle!);
        expect(event.defaultPrevented).toBe(true);
        expect(board.onAncestorContextMenu).not.toHaveBeenCalled();
        expect(dragHandle!.getAttribute("aria-expanded")).toBe("true");
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(readOpenMenuSnapshot()).toEqual(mobileSnapshot);

        // Right-clicking inside the open menu also suppresses native context menu (Electron).
        const firstMenuItem = document.querySelector<HTMLElement>('[role="menuitem"]')!;
        const nestedEvent = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
        });
        await act(async () => {
          firstMenuItem.dispatchEvent(nestedEvent);
        });
        expect(nestedEvent.defaultPrevented).toBe(true);
        expect(board.onAncestorContextMenu).not.toHaveBeenCalled();

        // Click "Move to top" -> executes reorder handler, closes menu, does not open item details.
        const moveToTop = Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent === "Move to top");
        expect(moveToTop).toBeDefined();
        await act(async () => {
          moveToTop!.click();
        });
        expect(fixture.moveItem).toHaveBeenCalledTimes(1);
        expect(fixture.moveItem.mock.lastCall?.[0]).toMatchObject({
          input: { itemId: "q-second", beforeItemId: "q-first" },
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();
        expect(dragHandle!.getAttribute("aria-expanded")).toBe("false");
        expect(document.querySelector('[role="dialog"]')).toBeNull();

        // Re-open via right-click and trigger a mergeAction ("Merge after…").
        await dispatchContextMenu(dragHandle!);
        const mergeAfter = Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent === "Merge after…");
        expect(mergeAfter).toBeDefined();
        await act(async () => {
          mergeAfter!.click();
        });
        expect(document.querySelector('[data-testid="vibe-merge-after-dialog"]')).not.toBeNull();
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });

        // Mobile tap behavior remains intact afterwards, reflecting the card's new top position
        // and matching desktop right-click parity.
        await act(async () => {
          mobileTrigger!.click();
        });
        const afterMoveMobileSnapshot = readOpenMenuSnapshot();
        expect(afterMoveMobileSnapshot).not.toBeNull();
        expect(
          afterMoveMobileSnapshot!
            .filter((entry) => entry.kind === "item")
            .slice(0, 4)
            .map((entry) => [entry.label, entry.disabled]),
        ).toEqual([
          ["Move to top", true],
          ["Move up", true],
          ["Move down", false],
          ["Move to bottom", false],
        ]);
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        await dispatchContextMenu(dragHandle!);
        expect(readOpenMenuSnapshot()).toEqual(afterMoveMobileSnapshot);
      } finally {
        await board.close();
      }
    });

    it("opens the same action menu across In progress, In review, and draggable Needs you lanes", async () => {
      const workingItem: VibeItem = {
        ...makeItem("w-1", "working"),
        title: "Working task",
        workspaceKind: "worktree",
        reviewRound: 1,
      };
      const reviewingItem: VibeItem = {
        ...makeItem("r-1", "reviewing"),
        title: "Reviewing task",
        workspaceKind: "worktree",
        reviewRound: 1,
      };
      const needsYouItem: VibeItem = {
        ...makeItem("n-1", "needs-you"),
        title: "Needs-you task",
        workspaceKind: "worktree",
        reviewRound: 1,
        attention: {
          kind: "review-cap",
          message: "Reached limit.",
          at: "2026-12-10T11:30:00.000Z" as IsoDateTime,
        },
      };
      const makeAcceptableReview = (itemId: VibeItemId): VibeReview => ({
        reviewId: `rev-${itemId}` as VibeReview["reviewId"],
        itemId,
        round: 1,
        reviewerThreadId: `thread-rev-${itemId}` as ThreadId,
        status: "failed",
        targetGrade: "A",
        grades: [{ discipline: "Code", grade: "B+", findings: "Close." }],
        summary: "Minor polish left.",
        reviewedCommit: "1234567890abcdef1234567890abcdef12345678",
        createdAt: "2026-12-10T11:20:00.000Z" as IsoDateTime,
        completedAt: "2026-12-10T11:25:00.000Z" as IsoDateTime,
      });

      const board = await setupBoard({
        items: [workingItem, reviewingItem, needsYouItem],
        reviews: [
          makeAcceptableReview(workingItem.itemId),
          makeAcceptableReview(reviewingItem.itemId),
          makeAcceptableReview(needsYouItem.itemId),
        ],
      });
      try {
        const lanes = [
          {
            dragLabel: "Drag Working task to Queue or Staged",
            mobileLabel: "Reorder or move Working task",
            expectedItems: [
              "Stop & return to queue",
              "Accept as Staged…",
              "Merge after…",
              "Merge together…",
            ],
          },
          {
            dragLabel: "Drag Reviewing task to Queue or Staged",
            mobileLabel: "Reorder or move Reviewing task",
            expectedItems: [
              "Stop & return to queue",
              "Accept as Staged…",
              "Merge after…",
              "Merge together…",
            ],
          },
          {
            dragLabel: "Drag Needs-you task to Staged",
            mobileLabel: "Reorder or move Needs-you task",
            expectedItems: [
              "Accept as Staged…",
              "Merge after…",
              "Contained in…",
              "Merge together…",
            ],
          },
        ] as const;

        for (const lane of lanes) {
          const mobileTrigger = board.container.querySelector<HTMLButtonElement>(
            `button[aria-label="${lane.mobileLabel}"]`,
          );
          const dragHandle = board.container.querySelector<HTMLButtonElement>(
            `button[aria-label="${lane.dragLabel}"]`,
          );
          expect(mobileTrigger, lane.mobileLabel).not.toBeNull();
          expect(dragHandle, lane.dragLabel).not.toBeNull();

          await act(async () => {
            mobileTrigger!.click();
          });
          const mobileSnapshot = readOpenMenuSnapshot();
          expect(
            mobileSnapshot!.filter((entry) => entry.kind === "item").map((entry) => entry.label),
          ).toEqual(lane.expectedItems);
          await act(async () => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          });

          const event = await dispatchContextMenu(dragHandle!);
          expect(event.defaultPrevented).toBe(true);
          expect(board.onAncestorContextMenu).not.toHaveBeenCalled();
          expect(readOpenMenuSnapshot()).toEqual(mobileSnapshot);
          expect(document.querySelector('[role="dialog"]')).toBeNull();

          await act(async () => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          });
          expect(document.querySelector('[role="menu"]')).toBeNull();
        }

        // Clicking "Accept as Staged…" from the Needs-you drag-handle context menu opens the accept dialog.
        const needsHandle = board.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Drag Needs-you task to Staged"]',
        )!;
        await dispatchContextMenu(needsHandle);
        const acceptItem = Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((el) => el.textContent === "Accept as Staged…");
        expect(acceptItem).toBeDefined();
        await act(async () => {
          acceptItem!.click();
        });
        expect(
          Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).some((el) =>
            el.textContent?.includes("Accept Round 1"),
          ),
        ).toBe(true);
      } finally {
        await board.close();
      }
    });

    it("closes on Escape, outside press, entering bulk-select mode, and starting a Queue search", async () => {
      const q1: VibeItem = {
        ...makeItem("q-a", "queued"),
        title: "Alpha task",
        position: 1,
        workspaceKind: "worktree",
      };
      const q2: VibeItem = {
        ...makeItem("q-b", "queued"),
        title: "Beta task",
        position: 2,
        workspaceKind: "worktree",
      };
      const board = await setupBoard({ items: [q1, q2] });
      try {
        const dragHandle = () =>
          board.container.querySelector<HTMLButtonElement>(
            'button[aria-label="Reorder Beta task"]',
          );

        // Escape dismissal.
        await dispatchContextMenu(dragHandle()!);
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();

        // Outside pointerdown dismissal.
        await dispatchContextMenu(dragHandle()!);
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        await act(async () => {
          document.body.dispatchEvent(
            new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
          );
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();

        // Entering bulk-select mode closes an open menu and does not pop it back open on exit.
        await dispatchContextMenu(dragHandle()!);
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        const bulkToggle = board.container.querySelector<HTMLButtonElement>(
          'button[aria-label="Select tickets in Queue"]',
        )!;
        await act(async () => {
          bulkToggle.click();
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();
        expect(dragHandle()).toBeNull();
        // Bulk-select card click still toggles selection as before.
        const betaCard = board.container.querySelector<HTMLElement>("#vibe-item-card-q-b")!;
        await act(async () => {
          betaCard.click();
        });
        expect(betaCard.getAttribute("aria-checked")).toBe("true");
        const doneBulk = Array.from(board.container.querySelectorAll("button")).find(
          (btn) => btn.textContent === "Done",
        )!;
        await act(async () => {
          doneBulk.click();
        });
        expect(dragHandle()).not.toBeNull();
        expect(document.querySelector('[role="menu"]')).toBeNull();

        // Searching Queue hides the drag handle, closes any open menu, and does not reopen it when cleared.
        await dispatchContextMenu(dragHandle()!);
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        const searchInput = board.container.querySelector<HTMLInputElement>(
          'input[aria-label="Search Queue"]',
        )!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            searchInput,
            "Beta",
          );
          searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(dragHandle()).toBeNull();
        expect(document.querySelector('[role="menu"]')).toBeNull();
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            searchInput,
            "",
          );
          searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(dragHandle()).not.toBeNull();
        expect(document.querySelector('[role="menu"]')).toBeNull();
      } finally {
        await board.close();
      }
    });

    defineTest.runIf(inBrowser)(
      "anchors cleanly on desktop, keeps pointer drag-and-drop working, and preserves phone tap menu",
      async () => {
        const { page } = await import("vite-plus/test/browser");
        await import("../../index.css");
        await page.viewport(1280, 800);

        const q1: VibeItem = {
          ...makeItem("q-top", "queued"),
          title: "Top queued item",
          position: 1,
          workspaceKind: "worktree",
        };
        const q2: VibeItem = {
          ...makeItem("q-bottom", "queued"),
          title: "Bottom queued item",
          position: 2,
          workspaceKind: "worktree",
        };
        const board = await setupBoard({ items: [q1, q2] });
        const pointer = await createPointer();
        try {
          const dragHandle = board.container.querySelector<HTMLButtonElement>(
            'button[aria-label="Reorder Bottom queued item"]',
          )!;
          const mobileTrigger = board.container.querySelector<HTMLButtonElement>(
            'button[aria-label="Reorder or move Bottom queued item"]',
          )!;
          expect(dragHandle.checkVisibility()).toBe(true);
          expect(mobileTrigger.checkVisibility()).toBe(false);

          // Simulate desktop right-click (pointerdown button=2 -> contextmenu -> pointerup button=2).
          const handleRect = dragHandle.getBoundingClientRect();
          const cx = handleRect.left + handleRect.width / 2;
          const cy = handleRect.top + handleRect.height / 2;
          const ctxEvent = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: cx,
            clientY: cy,
          });
          await act(async () => {
            dragHandle.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                cancelable: true,
                isPrimary: true,
                button: 2,
                clientX: cx,
                clientY: cy,
              }),
            );
            dragHandle.dispatchEvent(ctxEvent);
            dragHandle.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                cancelable: true,
                isPrimary: true,
                button: 2,
                clientX: cx,
                clientY: cy,
              }),
            );
          });
          expect(ctxEvent.defaultPrevented).toBe(true);

          // Menu stays open after right-button release, anchored cleanly below the handle inside viewport,
          // with no drag initiated and no detail dialog opened.
          const popup = await vi.waitFor(() => {
            const el = document.querySelector<HTMLElement>('[role="menu"]');
            expect(el?.checkVisibility()).toBe(true);
            return el!;
          });
          await settle(100);
          expect(board.container.querySelector('[data-dragging="true"]')).toBeNull();
          expect(document.querySelector('[data-slot="vibe-drag-overlay"]')).toBeNull();
          expect(document.querySelector('[role="dialog"]')).toBeNull();

          const popupRect = popup.getBoundingClientRect();
          expect(popupRect.left).toBeGreaterThanOrEqual(0);
          expect(popupRect.right).toBeLessThanOrEqual(1280);
          expect(popupRect.top).toBeGreaterThanOrEqual(handleRect.bottom - 2);
          expect(popupRect.bottom).toBeLessThanOrEqual(800);

          const desktopItems = Array.from(
            popup.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ).map((el) => el.textContent);
          expect(desktopItems).toEqual([
            "Move to top",
            "Move up",
            "Move down",
            "Move to bottom",
            "Start now",
            "Merge after…",
            "Contained in…",
            "Merge together…",
          ]);

          // Click outside closes the menu cleanly.
          await pointer.click({ x: 1200, y: 120 });
          await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());

          // Normal left-click pointer drag on the drag handle still reorders Queue items.
          const topCard = board.container.querySelector<HTMLElement>("#vibe-item-card-q-top")!;
          const topBox = topCard.getBoundingClientRect();
          await pointer.drag(centerOf(dragHandle), {
            x: topBox.left - 14,
            y: topBox.top + 12,
          });
          await vi.waitFor(() =>
            expect(fixture.moveItem.mock.lastCall?.[0]).toMatchObject({
              input: { itemId: "q-bottom", beforeItemId: "q-top" },
            }),
          );

          // At phone width, mobile grip button is shown instead of desktop drag handle and opens the same menu.
          await act(async () => page.viewport(390, 844));
          await board.render();
          await settle(100);
          expect(dragHandle.checkVisibility()).toBe(false);
          expect(mobileTrigger.checkVisibility()).toBe(true);
          expect(
            board.container
              .querySelector<HTMLElement>('[data-testid="vibe-item-more-q-bottom"]')!
              .checkVisibility(),
          ).toBe(false);
          await pointer.click(centerOf(mobileTrigger));
          const mobilePopup = await vi.waitFor(() => {
            const el = document.querySelector<HTMLElement>('[role="menu"]');
            expect(el?.checkVisibility()).toBe(true);
            return el!;
          });
          await settle(100);
          const mobileItems = Array.from(
            mobilePopup.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ).map((el) => el.textContent);
          expect(mobileItems).toEqual(desktopItems);
        } finally {
          await board.close();
        }
      },
    );
  });
});
