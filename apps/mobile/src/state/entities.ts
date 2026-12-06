import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ScopedProjectRef,
  ScopedThreadRef,
  ServerConfig,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import { useMemo } from "react";

import { appAtomRegistry } from "./atom-registry";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

const EMPTY_PROJECT_ATOM = Atom.make<EnvironmentProject | null>(null).pipe(
  Atom.withLabel("mobile-project:empty"),
);
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("mobile-thread-shell:empty"),
);
const EMPTY_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("mobile-server-config:empty"),
);
const EMPTY_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(
  Atom.withLabel("mobile-thread-shells:empty"),
);
const EMPTY_PROJECTS_ATOM = Atom.make<ReadonlyArray<EnvironmentProject>>([]).pipe(
  Atom.withLabel("mobile-projects:empty"),
);

export function useProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}

/**
 * Projects the thread lists group by. The Orchestrator and Storage cleanup are
 * Solla Code's own workspaces, not projects. Agents stays: its chats have no
 * other place in the phone's lists.
 */
export function useListedProjects(): ReadonlyArray<EnvironmentProject> {
  const projects = useProjects();
  return useMemo(
    () => projects.filter((project) => !isBuiltInProject(project) || isAgentsProjectId(project.id)),
    [projects],
  );
}

/**
 * Projects a user can pick when starting a new thread. Excludes every built-in
 * Solla workspace (Agents, Orchestrator, Storage cleanup, and Quick chat).
 */
export function useCreatableProjects(): ReadonlyArray<EnvironmentProject> {
  const projects = useProjects();
  return useMemo(() => projects.filter((project) => !isBuiltInProject(project)), [projects]);
}

/** The built-in workspace backing "No project" quick chats, when available. */
export function useQuickChatProject(): EnvironmentProject | null {
  const projects = useProjects();
  return useMemo(
    () => projects.find((project) => isQuickChatProjectId(project.id)) ?? null,
    [projects],
  );
}

export function useThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(environmentThreadShells.threadShellsAtom);
}

/** Subscribe to all thread shells only while `enabled` to avoid background-chat render fan-out. */
export function useThreadShellsWhen(enabled: boolean): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled ? environmentThreadShells.threadShellsAtom : EMPTY_THREAD_SHELLS_ATOM,
  );
}

/** Subscribe to all projects only while `enabled`. */
export function useProjectsWhen(enabled: boolean): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(enabled ? environmentProjects.projectsAtom : EMPTY_PROJECTS_ATOM);
}

export function useProject(ref: ScopedProjectRef | null): EnvironmentProject | null {
  return useAtomValue(ref === null ? EMPTY_PROJECT_ATOM : environmentProjects.projectAtom(ref));
}

export function useThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref),
  );
}

const EMPTY_THREAD_TITLE_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("mobile-thread-title:empty"),
);

/** A chat's title alone, so naming a chat does not follow every change to it. */
export function useThreadTitle(ref: ScopedThreadRef | null): string | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_TITLE_ATOM : environmentThreadShells.threadTitleAtom(ref),
  );
}

export function useEnvironmentServerConfig(
  environmentId: EnvironmentId | null,
): ServerConfig | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SERVER_CONFIG_ATOM
      : serverEnvironment.configValueAtom(environmentId),
  );
}

export function useServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return useAtomValue(environmentServerConfigsAtom);
}

export function readThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
}

export function readThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
}
