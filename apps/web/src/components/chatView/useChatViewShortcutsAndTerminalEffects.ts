import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { useEffect } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { resolveShortcutCommand } from "../../keybindings";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { shouldRedirectPasteToComposer, shouldTypeToFocusComposer } from "../chat/typeToFocus";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

/**
 * Manages chat-scoped terminal launch/focus lifecycle effects and global
 * keyboard shortcut, type-to-focus, and paste-to-focus listeners.
 */
export function useChatViewShortcutsAndTerminalEffects(
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
  rightPanel: ChatViewRightPanel,
) {
  const {
    embeddedSideChat,
    agentSurfaces,
    chatViewRootRef,
    composerRef,
    shouldUsePlanSidebarSheet,
    setTerminalFocusRequestId,
    setTerminalUiLaunchContext,
    terminalUiOpenByThreadRef,
    terminalUiState,
    terminalMainSurfaceActive,
    activeThreadKey,
    activeThreadId,
    rightPanelSurfaces,
    activeRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    visibleRightPanelTerminalSurface,
    rightPanelOpen,
    visibleRightPanelOpen,
    activeProject,
    visibleProjectScripts,
    handleMainSurfaceChange,
  } = threadState;
  const { keybindings, activeProjectCwd, activeThreadWorktreePath, onToggleDiff } = timelineState;
  const {
    focusComposer,
    showTerminalSurface,
    splitTerminal,
    createNewTerminal,
    closeTerminal,
    runProjectScript,
    closePreviewPanel,
    addTerminalSurface,
    closePanelTerminal,
    toggleRightPanelSplit,
    closeRightPanelSplit,
    activateRightPanelSurface,
    toggleRightPanel,
  } = rightPanel;

  useEffect(() => {
    if (!activeThreadId) {
      setTerminalUiLaunchContext(null);
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current) return current;
      if (current.threadId === activeThreadId) return current;
      return null;
    });
  }, [activeThreadId, setTerminalUiLaunchContext]);

  useEffect(() => {
    if (!activeThreadId || !activeProjectCwd) {
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current || current.threadId !== activeThreadId) {
        return current;
      }
      const settledCwd = projectScriptCwd({
        project: { cwd: activeProjectCwd },
        worktreePath: activeThreadWorktreePath,
      });
      if (
        settledCwd === current.cwd &&
        (activeThreadWorktreePath ?? null) === current.worktreePath
      ) {
        return null;
      }
      return current;
    });
  }, [activeProjectCwd, activeThreadId, activeThreadWorktreePath, setTerminalUiLaunchContext]);

  const rightPanelTerminalOpen = visibleRightPanelOpen && visibleRightPanelTerminalSurface !== null;
  useEffect(() => {
    if (terminalMainSurfaceActive || rightPanelTerminalOpen) {
      return;
    }
    setTerminalUiLaunchContext((current) =>
      current?.threadId === activeThreadId ? null : current,
    );
  }, [
    activeThreadId,
    rightPanelTerminalOpen,
    setTerminalUiLaunchContext,
    terminalMainSurfaceActive,
  ]);

  useEffect(() => {
    if (!activeThreadKey) return;
    const previous = terminalUiOpenByThreadRef.current[activeThreadKey] ?? false;
    const current = terminalMainSurfaceActive;

    if (!previous && current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      setTerminalFocusRequestId((value) => value + 1);
      return;
    } else if (previous && !current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      const frame = window.requestAnimationFrame(() => {
        focusComposer();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalUiOpenByThreadRef.current[activeThreadKey] = current;
  }, [
    activeThreadKey,
    focusComposer,
    setTerminalFocusRequestId,
    terminalMainSurfaceActive,
    terminalUiOpenByThreadRef,
  ]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (
        embeddedSideChat &&
        (!document.activeElement || !chatViewRootRef.current?.contains(document.activeElement))
      ) {
        return;
      }
      if (!activeThreadId || isCommandPaletteOpen()) {
        return;
      }
      const terminalFocusOwner = getTerminalFocusOwner();
      if (event.defaultPrevented && terminalFocusOwner === null) {
        return;
      }
      const shortcutContext = {
        terminalFocus: terminalFocusOwner !== null,
        terminalOpen: terminalMainSurfaceActive,
        modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      };

      if (
        !shortcutContext.terminalFocus &&
        !shortcutContext.modelPickerOpen &&
        shouldTypeToFocusComposer(event)
      ) {
        if (composerRef.current?.insertTextAtEnd(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "terminal.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (agentSurfaces) {
          if (rightPanelOpen && visibleSecondaryRightPanelSurface?.kind === "terminal") {
            closeRightPanelSplit();
          } else if (rightPanelOpen && activeRightPanelSurface?.kind === "terminal") {
            closePreviewPanel();
          } else {
            const terminal = rightPanelSurfaces.find((surface) => surface.kind === "terminal");
            if (terminal) activateRightPanelSurface(terminal);
            else addTerminalSurface();
          }
          return;
        }
        handleMainSurfaceChange(terminalMainSurfaceActive ? "chat" : "terminal");
        return;
      }

      if (command === "rightPanel.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalMainSurfaceActive) {
          toggleRightPanel();
        }
        return;
      }

      if (command === "rightPanel.toggleSplit") {
        event.preventDefault();
        event.stopPropagation();
        if (visibleRightPanelOpen && !shouldUsePlanSidebarSheet) {
          toggleRightPanelSplit();
        }
        return;
      }

      if (command === "terminal.split") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          // The panel is one terminal per tab, so there is nothing to split
          // into: the shortcut opens another terminal instead of dying quietly.
          // The terminals view below still splits.
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        splitTerminal();
        return;
      }

      if (command === "terminal.splitVertical") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        splitTerminal("vertical");
        return;
      }

      if (command === "terminal.close") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" && visibleRightPanelTerminalSurface) {
          closePanelTerminal(visibleRightPanelTerminalSurface.activeTerminalId);
          return;
        }
        if (!terminalMainSurfaceActive) return;
        closeTerminal(terminalUiState.activeTerminalId);
        return;
      }

      if (command === "terminal.new") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        createNewTerminal();
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleDiff();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        composerRef.current?.toggleModelPicker();
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject) return;
      const script = visibleProjectScripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      void runProjectScript(script);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    activeProject,
    visibleProjectScripts,
    activeRightPanelSurface,
    activateRightPanelSurface,
    agentSurfaces,
    chatViewRootRef,
    rightPanelOpen,
    rightPanelSurfaces,
    closePreviewPanel,
    addTerminalSurface,
    terminalUiState.activeTerminalId,
    activeThreadId,
    closeTerminal,
    closePanelTerminal,
    createNewTerminal,
    handleMainSurfaceChange,
    showTerminalSurface,
    runProjectScript,
    splitTerminal,
    keybindings,
    onToggleDiff,
    toggleRightPanel,
    toggleRightPanelSplit,
    closeRightPanelSplit,
    visibleRightPanelOpen,
    shouldUsePlanSidebarSheet,
    visibleSecondaryRightPanelSurface,
    visibleRightPanelTerminalSurface,
    terminalMainSurfaceActive,
    composerRef,
    embeddedSideChat,
  ]);

  // Paste-to-focus: the resting composer blurs on a click into the timeline,
  // so a paste that follows has no editable target and would be dropped.
  // Route the full ClipboardEvent through the composer's paste pipeline so
  // staged Cut transfers, clipboard images/files, and plain text all land.
  useEffect(() => {
    const handler = (event: ClipboardEvent) => {
      if (
        embeddedSideChat &&
        (!document.activeElement || !chatViewRootRef.current?.contains(document.activeElement))
      ) {
        return;
      }
      if (!activeThreadId || isCommandPaletteOpen()) return;
      if (getTerminalFocusOwner() !== null) return;
      if (composerRef.current?.isModelPickerOpen()) return;
      if (!shouldRedirectPasteToComposer(event)) return;
      if (composerRef.current?.handleClipboardPaste(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("paste", handler, true);
    return () => window.removeEventListener("paste", handler, true);
  }, [activeThreadId, chatViewRootRef, composerRef, embeddedSideChat]);

  return { rightPanelTerminalOpen };
}
