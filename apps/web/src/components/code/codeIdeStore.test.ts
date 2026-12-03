import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  isSameWorkspaceRoot,
  normalizeExternalFolderPath,
  selectThreadCodeIdeState,
  useCodeIdeStore,
} from "./codeIdeStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-code-A"));
const refB = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-code-B"));

beforeEach(() => {
  useCodeIdeStore.setState({
    byThreadKey: {},
    breakpointsByWorkspaceKey: {},
    recentExternalFoldersByEnvId: {},
    pendingRevealByThreadKey: {},
  });
});

describe("codeIdeStore", () => {
  it("tracks open tabs and active file independently per thread", () => {
    useCodeIdeStore.getState().openFile(refA, "src/index.ts", { line: 42, column: 5 });
    useCodeIdeStore.getState().openFile(refA, "src/util.ts");
    useCodeIdeStore.getState().openFile(refB, "README.md");

    const stateA = selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refA);
    const stateB = selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refB);

    expect(stateA.openTabs).toEqual(["src/index.ts", "src/util.ts"]);
    expect(stateA.activeTabPath).toBe("src/util.ts");
    expect(stateB.openTabs).toEqual(["README.md"]);
    expect(stateB.activeTabPath).toBe("README.md");

    useCodeIdeStore.getState().closeTab(refA, "src/util.ts");
    expect(
      selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refA).activeTabPath,
    ).toBe("src/index.ts");
  });

  it("retargets open tabs and language overrides on rename and removes on delete", () => {
    useCodeIdeStore.getState().openFile(refA, "src/old/a.ts");
    useCodeIdeStore.getState().setLanguageOverride(refA, "src/old/a.ts", "tsx");
    useCodeIdeStore.getState().retargetPath(refA, "src/old", "src/new");

    const renamed = selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refA);
    expect(renamed.openTabs).toEqual(["src/new/a.ts"]);
    expect(renamed.activeTabPath).toBe("src/new/a.ts");
    expect(renamed.languageOverrides["src/new/a.ts"]).toBe("tsx");

    useCodeIdeStore.getState().removePath(refA, "src/new");
    const afterRemove = selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refA);
    expect(afterRemove.openTabs).toEqual([]);
    expect(afterRemove.languageOverrides).toEqual({});
  });

  it("manages workspace breakpoints and conditional expressions", () => {
    const ws = "env-1:/Users/me/project";
    useCodeIdeStore.getState().toggleBreakpoint(ws, "src/app.ts", 15);
    useCodeIdeStore.getState().setBreakpointCondition(ws, "src/app.ts", 15, "count > 3");
    expect(useCodeIdeStore.getState().breakpointsByWorkspaceKey[ws]).toEqual([
      {
        id: "src/app.ts:15",
        relativePath: "src/app.ts",
        line: 15,
        enabled: true,
        condition: "count > 3",
      },
    ]);

    useCodeIdeStore.getState().retargetWorkspaceBreakpoints(ws, "src/app.ts", "src/main.ts");
    expect(useCodeIdeStore.getState().breakpointsByWorkspaceKey[ws]).toEqual([
      {
        id: "src/main.ts:15",
        relativePath: "src/main.ts",
        line: 15,
        enabled: true,
        condition: "count > 3",
      },
    ]);

    useCodeIdeStore.getState().toggleBreakpointEnabled(ws, "src/main.ts:15");
    expect(useCodeIdeStore.getState().breakpointsByWorkspaceKey[ws]?.[0]?.enabled).toBe(false);

    useCodeIdeStore.getState().removeWorkspaceBreakpoints(ws, "src/main.ts");
    expect(useCodeIdeStore.getState().breakpointsByWorkspaceKey[ws]).toEqual([]);
  });

  it("saves external folder roots independently per thread, resets tabs and language overrides on switch, and tracks recents per environment", () => {
    const envId = "env-1" as EnvironmentId;
    useCodeIdeStore.getState().openFile(refA, "src/index.ts", { line: 10 });
    useCodeIdeStore.getState().setLanguageOverride(refA, "src/index.ts", "tsx");
    useCodeIdeStore.getState().openFile(refB, "README.md");

    useCodeIdeStore
      .getState()
      .setCustomRootPath(refA, envId, "/Users/me/other-repo/", "/Users/me/main-project");

    const stateA = selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refA);
    const stateB = selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refB);

    expect(stateA.customRootPath).toBe("/Users/me/other-repo");
    expect(stateA.openTabs).toEqual([]);
    expect(stateA.activeTabPath).toBeNull();
    expect(stateA.languageOverrides).toEqual({});
    // Thread B keeps its own project root and tabs untouched
    expect(stateB.customRootPath).toBeNull();
    expect(stateB.openTabs).toEqual(["README.md"]);
    expect(useCodeIdeStore.getState().recentExternalFoldersByEnvId[envId]).toEqual([
      "/Users/me/other-repo",
    ]);

    // Selecting the project root itself normalizes back to null (default project root)
    useCodeIdeStore
      .getState()
      .setCustomRootPath(refA, envId, "/Users/me/main-project/", "/Users/me/main-project");
    expect(
      selectThreadCodeIdeState(useCodeIdeStore.getState().byThreadKey, refA).customRootPath,
    ).toBeNull();
  });

  it("normalizes POSIX, Windows, and UNC paths cleanly", () => {
    expect(normalizeExternalFolderPath("/Users/me/app///")).toBe("/Users/me/app");
    expect(normalizeExternalFolderPath("/")).toBe("/");
    expect(normalizeExternalFolderPath("D:/Packages/Core/")).toBe("D:/Packages/Core");
    expect(normalizeExternalFolderPath("D:\\")).toBe("D:\\");
    expect(normalizeExternalFolderPath("\\\\")).toBeNull();
    expect(normalizeExternalFolderPath("\\\\server\\share\\repo\\")).toBe(
      "\\\\server\\share\\repo",
    );
    expect(isSameWorkspaceRoot("D:\\Packages\\Core\\", "d:/packages/core")).toBe(true);
    expect(isSameWorkspaceRoot("\\\\Server\\Share\\Repo\\", "\\\\server\\share\\repo")).toBe(true);
    expect(isSameWorkspaceRoot("/Users/me/app", "/Users/me/app/")).toBe(true);
  });
});
