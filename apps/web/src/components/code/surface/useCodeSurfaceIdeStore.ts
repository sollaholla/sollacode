import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";

import { isSameWorkspaceRoot, selectThreadCodeIdeState, useCodeIdeStore } from "../codeIdeStore";
import { EMPTY_BREAKPOINTS, EMPTY_RECENT_FOLDERS } from "./codeSurfaceUtils";

export function useCodeSurfaceIdeStore(
  environmentId: EnvironmentId,
  cwd: string,
  projectName: string,
  threadRef: ScopedThreadRef,
) {
  const threadKey = scopedThreadKey(threadRef);

  const ideState = useCodeIdeStore((state) =>
    selectThreadCodeIdeState(state.byThreadKey, threadRef),
  );
  const recentExternalFolders = useCodeIdeStore(
    (state) => state.recentExternalFoldersByEnvId[environmentId] ?? EMPTY_RECENT_FOLDERS,
  );
  const customRootPath = ideState.customRootPath ?? null;
  const isExternalRoot = customRootPath !== null && !isSameWorkspaceRoot(customRootPath, cwd);
  const effectiveCwd = isExternalRoot ? customRootPath : cwd;
  const effectiveWorkspaceName = isExternalRoot
    ? inferProjectTitleFromPath(effectiveCwd)
    : projectName;
  const workspaceKey = `${environmentId}:${effectiveCwd}`;

  const pendingReveal = useCodeIdeStore(
    (state) => state.pendingRevealByThreadKey[threadKey] ?? null,
  );
  const workspaceBreakpoints = useCodeIdeStore(
    (state) => state.breakpointsByWorkspaceKey[workspaceKey] ?? EMPTY_BREAKPOINTS,
  );

  const openFileAction = useCodeIdeStore((state) => state.openFile);
  const setCustomRootPathAction = useCodeIdeStore((state) => state.setCustomRootPath);
  const clearPendingRevealAction = useCodeIdeStore((state) => state.clearPendingReveal);
  const setActiveTabAction = useCodeIdeStore((state) => state.setActiveTab);
  const closeTabAction = useCodeIdeStore((state) => state.closeTab);
  const closeOtherTabsAction = useCodeIdeStore((state) => state.closeOtherTabs);
  const closeAllTabsAction = useCodeIdeStore((state) => state.closeAllTabs);
  const retargetPathAction = useCodeIdeStore((state) => state.retargetPath);
  const removePathAction = useCodeIdeStore((state) => state.removePath);
  const setSidebarOpenAction = useCodeIdeStore((state) => state.setSidebarOpen);
  const setSidebarViewAction = useCodeIdeStore((state) => state.setSidebarView);
  const toggleSidebarViewAction = useCodeIdeStore((state) => state.toggleSidebarView);
  const setSidebarWidthAction = useCodeIdeStore((state) => state.setSidebarWidth);
  const setBottomPanelOpenAction = useCodeIdeStore((state) => state.setBottomPanelOpen);
  const setBottomPanelTabAction = useCodeIdeStore((state) => state.setBottomPanelTab);
  const setBottomPanelHeightAction = useCodeIdeStore((state) => state.setBottomPanelHeight);
  const toggleBlameAction = useCodeIdeStore((state) => state.toggleBlame);
  const setBlameDisplayModeAction = useCodeIdeStore((state) => state.setBlameDisplayMode);
  const setLanguageOverrideAction = useCodeIdeStore((state) => state.setLanguageOverride);
  const toggleBreakpointAction = useCodeIdeStore((state) => state.toggleBreakpoint);
  const setBreakpointConditionAction = useCodeIdeStore((state) => state.setBreakpointCondition);
  const toggleBreakpointEnabledAction = useCodeIdeStore((state) => state.toggleBreakpointEnabled);
  const removeBreakpointAction = useCodeIdeStore((state) => state.removeBreakpoint);
  const retargetWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.retargetWorkspaceBreakpoints,
  );
  const removeWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.removeWorkspaceBreakpoints,
  );
  const clearWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.clearWorkspaceBreakpoints,
  );

  return {
    ideState,
    recentExternalFolders,
    isExternalRoot,
    effectiveCwd,
    effectiveWorkspaceName,
    workspaceKey,
    pendingReveal,
    workspaceBreakpoints,
    openFileAction,
    setCustomRootPathAction,
    clearPendingRevealAction,
    setActiveTabAction,
    closeTabAction,
    closeOtherTabsAction,
    closeAllTabsAction,
    retargetPathAction,
    removePathAction,
    setSidebarOpenAction,
    setSidebarViewAction,
    toggleSidebarViewAction,
    setSidebarWidthAction,
    setBottomPanelOpenAction,
    setBottomPanelTabAction,
    setBottomPanelHeightAction,
    toggleBlameAction,
    setBlameDisplayModeAction,
    setLanguageOverrideAction,
    toggleBreakpointAction,
    setBreakpointConditionAction,
    toggleBreakpointEnabledAction,
    removeBreakpointAction,
    retargetWorkspaceBreakpointsAction,
    removeWorkspaceBreakpointsAction,
    clearWorkspaceBreakpointsAction,
  };
}
