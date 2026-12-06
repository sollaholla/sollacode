import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  buildEnvironmentQueryView,
  createEmptyEnvironmentQueryAtom,
  formatEnvironmentQueryError,
  resolveAtomCommandOptions,
  resolveAtomQueryRunnerOptions,
} from "./clientBindings.ts";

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
    expect(resolveAtomQueryRunnerOptions(undefined, labeled).label).toBe(
      "web-environment-query:empty",
    );
    expect(resolveAtomQueryRunnerOptions("custom", labeled).label).toBe("custom");
    expect(resolveAtomQueryRunnerOptions(undefined, Atom.make(0)).label).toBe("atom query");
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
});
