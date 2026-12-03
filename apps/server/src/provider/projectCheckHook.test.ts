import * as NodeOS from "node:os";

import { describe, expect, it } from "vite-plus/test";

import {
  makeProjectCheckGate,
  PROJECT_CHECK_MAX_ATTEMPTS,
  projectCheckHooks,
  runProjectCheck,
  type ProjectCheck,
} from "./projectCheckHook.ts";

const check = (command: string): ProjectCheck => ({
  name: "Test",
  command,
  cwd: NodeOS.tmpdir(),
  env: { SOLLA_CHECK_MARKER: "from-project" },
});

describe("runProjectCheck", () => {
  it("reports the exit code and the end of the output", async () => {
    const result = await runProjectCheck(
      check(`node -e "console.log(process.env.SOLLA_CHECK_MARKER); process.exit(3)"`),
    );
    expect(result.exitCode).toBe(3);
    expect(result.output).toContain("from-project");
    expect(result.timedOut).toBe(false);
  });

  it("stops a check that runs past its time", async () => {
    const result = await runProjectCheck(
      check(`node -e "setInterval(() => {}, 1000)" && echo unexpected completion`),
      {
        timeoutMs: 200,
      },
    );
    expect(result.timedOut).toBe(true);
  });
});

describe("makeProjectCheckGate", () => {
  it("lets a turn that edited nothing finish without running the check", async () => {
    let runs = 0;
    const gate = makeProjectCheckGate(check("true"), async () => {
      runs += 1;
      return { exitCode: 1, output: "", timedOut: false };
    });
    expect(await gate.beforeStop()).toEqual({ block: false });
    expect(runs).toBe(0);
  });

  it("sends the agent back with the failure, then lets it finish once the check passes", async () => {
    let exitCode = 1;
    const gate = makeProjectCheckGate(check("pnpm test"), async () => ({
      exitCode,
      output: "1 failed: adds numbers",
      timedOut: false,
    }));
    gate.noteEdit();
    const blocked = await gate.beforeStop();
    expect(blocked.block).toBe(true);
    if (blocked.block) {
      expect(blocked.reason).toContain("`pnpm test`");
      expect(blocked.reason).toContain("1 failed: adds numbers");
    }
    exitCode = 0;
    expect(await gate.beforeStop()).toEqual({ block: false });
    // Passing clears the edit, so the next quiet turn does not rerun it.
    exitCode = 1;
    expect(await gate.beforeStop()).toEqual({ block: false });
  });

  it("gives up after repeated failures so a broken check cannot trap the agent", async () => {
    const gate = makeProjectCheckGate(check("false"), async () => ({
      exitCode: 1,
      output: "",
      timedOut: false,
    }));
    gate.noteEdit();
    for (let attempt = 1; attempt < PROJECT_CHECK_MAX_ATTEMPTS; attempt += 1) {
      expect((await gate.beforeStop()).block).toBe(true);
    }
    const last = await gate.beforeStop();
    expect(last.block).toBe(false);
    expect(last.block === false && last.notice).toContain("still fails");
  });
});

describe("projectCheckHooks", () => {
  it("blocks Claude's stop with the reason after an edit tool ran", async () => {
    const hooks = projectCheckHooks(check("false"), async () => ({
      exitCode: 2,
      output: "lint error",
      timedOut: false,
    }));
    expect(hooks.PostToolUse[0]?.matcher).toBe("Edit|MultiEdit|Write|NotebookEdit");
    const signal = new AbortController().signal;
    await hooks.PostToolUse[0]?.hooks[0]?.();
    const output = await hooks.Stop[0]?.hooks[0]?.({}, undefined, { signal });
    expect(output).toMatchObject({ decision: "block" });
    expect(JSON.stringify(output)).toContain("lint error");
  });
});
