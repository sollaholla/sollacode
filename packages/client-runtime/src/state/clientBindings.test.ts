import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import {
  buildEnvironmentQueryView,
  createClientPresentationBindings,
  createClientThreadCreatorLabelBinding,
  createEmptyEnvironmentQueryAtom,
  createEnvironmentQueryBinding,
  formatEnvironmentQueryError,
  normalizeAtomQueryRunnerOptions,
  readEnvironmentThreadState,
  resolveAtomCommandOptions,
  resolveAtomQueryRunnerOptions,
  runAtomQueryTarget,
} from "./clientBindings.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threads.ts";
import type { VmAgentRegistryView } from "./vmAgents.ts";

describe("clientBindings shared state helpers", () => {
  it("normalizes command options from string shorthand and object forms", () => {
    expect(resolveAtomCommandOptions("save", "fallback")).toEqual({
      label: "save",
      reportFailure: true,
      reportDefect: true,
    });
    expect(resolveAtomCommandOptions({ reportFailure: false }, "fallback")).toEqual({
      label: "fallback",
      reportFailure: false,
      reportDefect: true,
    });
  });

  it("resolves query runner labels from explicit option, atom label, or fallback", () => {
    const labeled = createEmptyEnvironmentQueryAtom("web");
    expect(normalizeAtomQueryRunnerOptions("custom")).toEqual({
      label: "custom",
      reportFailure: true,
      reportDefect: true,
    });
    expect(normalizeAtomQueryRunnerOptions({ reportDefect: false })).toEqual({
      label: undefined,
      reportFailure: true,
      reportDefect: false,
    });
    expect(resolveAtomQueryRunnerOptions(undefined, labeled).label).toBe(
      "web-environment-query:empty",
    );
    expect(resolveAtomQueryRunnerOptions("custom", labeled).label).toBe("custom");
    expect(resolveAtomQueryRunnerOptions(undefined, Atom.make(0)).label).toBe("atom query");
  });

  it("executes a query family target through runAtomQueryTarget", async () => {
    const registry = AtomRegistry.make();
    try {
      const family = (value: string) =>
        Atom.make(AsyncResult.success(`value:${value}`)).pipe(Atom.withLabel("demo-query"));
      const result = await runAtomQueryTarget(registry, family, "alpha", {
        reportFailure: false,
      });
      expect(result).toMatchObject({
        _tag: "Success",
        value: "value:alpha",
        waiting: false,
      });
    } finally {
      registry.dispose();
    }
  });

  it("formats query errors and builds view snapshots consistently", () => {
    const atom = Atom.make(AsyncResult.initial<string, Error>(true));
    const noop = () => {};

    expect(formatEnvironmentQueryError(Cause.fail(new Error("Offline")))).toBe("Offline");
    expect(formatEnvironmentQueryError(Cause.fail("non-error"))).toBe(
      "The environment request failed.",
    );

    expect(buildEnvironmentQueryView(atom, AsyncResult.success("ok"), noop)).toEqual({
      data: "ok",
      error: null,
      isPending: false,
      refresh: noop,
    });

    expect(
      buildEnvironmentQueryView(atom, AsyncResult.failure(Cause.fail(new Error("Boom"))), noop),
    ).toEqual({
      data: null,
      error: "Boom",
      isPending: false,
      refresh: noop,
    });
  });

  it("selects empty fallback or active atom via createEnvironmentQueryBinding", () => {
    const binding = createEnvironmentQueryBinding("mobile");
    const active = Atom.make(AsyncResult.success("ready"));
    expect(binding.selectAtom(null)).toBe(binding.emptyAtom);
    expect(binding.selectAtom(active)).toBe(active);
  });

  it("unwraps thread state results with empty fallback", () => {
    const loaded: EnvironmentThreadState = {
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status: "live",
    };
    expect(readEnvironmentThreadState(AsyncResult.initial(true))).toBe(
      EMPTY_ENVIRONMENT_THREAD_STATE,
    );
    expect(readEnvironmentThreadState(AsyncResult.failure(Cause.fail(new Error("offline"))))).toBe(
      EMPTY_ENVIRONMENT_THREAD_STATE,
    );
    expect(readEnvironmentThreadState(AsyncResult.success(loaded))).toBe(loaded);
  });

  it("selects null or derived thread creator labels via createClientThreadCreatorLabelBinding", () => {
    const environmentId = EnvironmentId.make("studio");
    const creatorThreadId = ThreadId.make("creator-1");
    const registry = AtomRegistry.make();
    try {
      const binding = createClientThreadCreatorLabelBinding({
        labelPrefix: "web",
        threadShellAtom: (ref) =>
          Atom.make(
            ref.threadId === creatorThreadId
              ? {
                  id: creatorThreadId,
                  projectId: ProjectId.make("project-1"),
                  title: "Release checklist",
                  isSideChat: false,
                  sideChatParentThreadId: null,
                }
              : null,
          ),
        agents: () =>
          Atom.make<AsyncResult.AsyncResult<VmAgentRegistryView, unknown>>(
            AsyncResult.success<VmAgentRegistryView>({ type: "snapshot", agents: [] }),
          ),
      });

      expect(
        registry.get(binding.selectLabelAtom({ environmentId, createdByThreadId: null })),
      ).toBeNull();
      expect(
        registry.get(
          binding.selectLabelAtom({ environmentId, createdByThreadId: creatorThreadId }),
        ),
      ).toBe("Created by “Release checklist”");
    } finally {
      registry.dispose();
    }
  });

  it("tracks readiness and selects null or environment presentation via createClientPresentationBindings", () => {
    const environmentId = EnvironmentId.make("studio");
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: false,
      entries: new Map([
        [
          environmentId,
          {
            target: new PrimaryConnectionTarget({
              environmentId,
              label: "Studio Mac",
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
          },
        ],
      ]),
    });
    const binding = createClientPresentationBindings({
      labelPrefix: "web",
      catalogValueAtom: catalogAtom,
      stateAtom: () => Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
      serverConfigValueAtom: () => Atom.make(null),
    });
    const registry = AtomRegistry.make();
    try {
      expect(registry.get(binding.isReadyAtom)).toBe(false);
      expect(registry.get(binding.selectPresentationAtom(null))).toBeNull();
      expect(registry.get(binding.selectPresentationAtom(environmentId))?.entry.target.label).toBe(
        "Studio Mac",
      );

      registry.set(catalogAtom, {
        ...registry.get(catalogAtom),
        isReady: true,
      });
      expect(registry.get(binding.isReadyAtom)).toBe(true);
    } finally {
      registry.dispose();
    }
  });
});
