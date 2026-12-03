import { describe, expect, it } from "vite-plus/test";
import {
  checkProjectScript,
  projectScriptCwd,
  projectScriptRuntimeEnv,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";

import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  primaryProjectScript,
  projectScriptIdFromCommand,
  resolveProjectScriptTerminalTarget,
  withoutExclusiveScriptFlags,
} from "./projectScripts";

describe("projectScripts helpers", () => {
  it("builds scripts with preview settings", () => {
    expect(
      buildProjectScript("dev", {
        name: "Dev server",
        command: "pnpm dev",
        icon: "debug",
        runOnWorktreeCreate: false,
        checkBeforeDone: false,
        previewUrl: "http://localhost:5733",
        autoOpenPreview: true,
      }),
    ).toEqual({
      id: "dev",
      name: "Dev server",
      command: "pnpm dev",
      icon: "debug",
      runOnWorktreeCreate: false,
      previewUrl: "http://localhost:5733",
      autoOpenPreview: true,
    });
  });

  it("omits preview settings when no preview URL is configured", () => {
    expect(
      buildProjectScript("test", {
        name: "Test",
        command: "pnpm test",
        icon: "test",
        runOnWorktreeCreate: false,
        checkBeforeDone: false,
        previewUrl: null,
        autoOpenPreview: false,
      }),
    ).toEqual({
      id: "test",
      name: "Test",
      command: "pnpm test",
      icon: "test",
      runOnWorktreeCreate: false,
    });
  });

  it("marks the project's check and keeps one check per project", () => {
    const check = buildProjectScript("test", {
      name: "Test",
      command: "pnpm test",
      icon: "test",
      runOnWorktreeCreate: false,
      checkBeforeDone: true,
      previewUrl: null,
      autoOpenPreview: false,
    });
    expect(check.checkBeforeDone).toBe(true);
    expect(checkProjectScript([check], "project-1", null)?.id).toBe("test");
    const released = withoutExclusiveScriptFlags(check, {
      runOnWorktreeCreate: false,
      checkBeforeDone: true,
    });
    expect(released.checkBeforeDone).toBeUndefined();
    expect(
      withoutExclusiveScriptFlags(check, { runOnWorktreeCreate: true, checkBeforeDone: false }),
    ).toBe(check);
  });

  it("builds and parses script run commands", () => {
    const command = commandForProjectScript("lint");
    expect(command).toBe("script.lint.run");
    expect(projectScriptIdFromCommand(command)).toBe("lint");
    expect(projectScriptIdFromCommand("terminal.toggle")).toBeNull();
  });

  it("slugifies and dedupes project script ids", () => {
    expect(nextProjectScriptId("Run Tests", [])).toBe("run-tests");
    expect(nextProjectScriptId("Run Tests", ["run-tests"])).toBe("run-tests-2");
    expect(nextProjectScriptId("!!!", [])).toBe("script");
  });

  it("resolves primary and setup scripts", () => {
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "bun install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
      {
        id: "test",
        name: "Test",
        command: "bun test",
        icon: "test" as const,
        runOnWorktreeCreate: false,
      },
    ];

    expect(primaryProjectScript(scripts)?.id).toBe("test");
    expect(setupProjectScript(scripts)?.id).toBe("setup");
  });

  it("selects the active sidebar terminal when idle and opens a new sidebar tab when busy or requested", () => {
    expect(
      resolveProjectScriptTerminalTarget({
        panelActiveTerminalId: "term-2",
        fallbackActiveTerminalId: "term-1",
        knownTerminalIds: ["term-1", "term-2"],
        panelTerminalIds: ["term-2"],
        runningTerminalIds: ["term-1"],
        defaultTerminalId: "term-1",
      }),
    ).toEqual({ terminalId: "term-2", shouldCreateNewTerminal: false });

    expect(
      resolveProjectScriptTerminalTarget({
        panelActiveTerminalId: "term-2",
        fallbackActiveTerminalId: "term-1",
        knownTerminalIds: ["term-1", "term-2"],
        panelTerminalIds: ["term-2"],
        runningTerminalIds: ["term-2"],
        defaultTerminalId: "term-1",
      }),
    ).toEqual({ terminalId: "term-3", shouldCreateNewTerminal: true });

    expect(
      resolveProjectScriptTerminalTarget({
        panelActiveTerminalId: null,
        fallbackActiveTerminalId: null,
        knownTerminalIds: [],
        panelTerminalIds: [],
        runningTerminalIds: [],
        defaultTerminalId: "term-1",
      }),
    ).toEqual({ terminalId: "term-1", shouldCreateNewTerminal: false });

    expect(
      resolveProjectScriptTerminalTarget({
        panelActiveTerminalId: "term-1",
        fallbackActiveTerminalId: "term-1",
        knownTerminalIds: ["term-1"],
        panelTerminalIds: ["term-1"],
        runningTerminalIds: [],
        defaultTerminalId: "term-1",
        preferNewTerminal: true,
      }),
    ).toEqual({ terminalId: "term-2", shouldCreateNewTerminal: true });
  });

  it("builds default runtime env for scripts", () => {
    const env = projectScriptRuntimeEnv({
      project: { cwd: "/repo" },
      worktreePath: "/repo/worktree-a",
    });

    expect(env).toMatchObject({
      T3CODE_PROJECT_ROOT: "/repo",
      T3CODE_WORKTREE_PATH: "/repo/worktree-a",
    });
  });

  it("allows overriding runtime env values", () => {
    const env = projectScriptRuntimeEnv({
      project: { cwd: "/repo" },
      extraEnv: {
        T3CODE_PROJECT_ROOT: "/custom-root",
        CUSTOM_FLAG: "1",
      },
    });

    expect(env.T3CODE_PROJECT_ROOT).toBe("/custom-root");
    expect(env.CUSTOM_FLAG).toBe("1");
    expect(env.T3CODE_WORKTREE_PATH).toBeUndefined();
  });

  it("prefers the worktree path for script cwd resolution", () => {
    expect(
      projectScriptCwd({
        project: { cwd: "/repo" },
        worktreePath: "/repo/worktree-a",
      }),
    ).toBe("/repo/worktree-a");
    expect(
      projectScriptCwd({
        project: { cwd: "/repo" },
        worktreePath: null,
      }),
    ).toBe("/repo");
  });
});
