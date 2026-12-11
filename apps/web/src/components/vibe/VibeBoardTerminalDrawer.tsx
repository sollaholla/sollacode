import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ResolvedKeybindingsConfig,
  TerminalOpenInput,
  ThreadId,
} from "@t3tools/contracts";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import { XIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useTerminalSessionReconciliation } from "../../hooks/useTerminalSessionReconciliation";
import { terminalEnvironment } from "../../state/terminal";
import { useKnownTerminalSessions, useTerminalMetadataLoaded } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { ThreadTerminalDrawerMount } from "../chat/PersistentThreadTerminal";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const DEFAULT_BOARD_TERMINAL_COLS = 120;
const DEFAULT_BOARD_TERMINAL_ROWS = 30;
const EMPTY_PERSISTED_TERMINAL_IDS: readonly string[] = [];

export interface VibeBoardTerminalDrawerProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly focusRequestId: number;
  readonly onHide: () => void;
}

/**
 * Collapsible bottom terminal drawer for project actions launched directly from
 * a Vibe board so users can run scripts and inspect live output without leaving
 * the board.
 */
export const VibeBoardTerminalDrawer = memo(function VibeBoardTerminalDrawer({
  environmentId,
  threadId,
  cwd,
  keybindings,
  focusRequestId,
  onHide,
}: VibeBoardTerminalDrawerProps) {
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const closeTerminalMutation = useAtomCommand(terminalEnvironment.close, "terminal close");
  const [localFocusRequestId, setLocalFocusRequestId] = useState(0);
  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const storeNewTerminal = useTerminalUiStateStore((state) => state.newTerminal);
  const storeSetActiveTerminal = useTerminalUiStateStore((state) => state.setActiveTerminal);
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);
  const storeSetTerminalHeight = useTerminalUiStateStore((state) => state.setTerminalHeight);
  const storeRejectPendingTerminalOpen = useTerminalUiStateStore(
    (state) => state.rejectPendingTerminalOpen,
  );
  const knownSessions = useKnownTerminalSessions({ environmentId, threadId });
  const terminalMetadataLoaded = useTerminalMetadataLoaded(environmentId);
  const terminalThreadStateKey = useMemo(() => scopedThreadKey(threadRef), [threadRef]);
  const suppressedTerminalIds = useTerminalUiStateStore(
    (state) =>
      state.suppressedTerminalIdsByThreadKey[terminalThreadStateKey] ??
      EMPTY_PERSISTED_TERMINAL_IDS,
  );
  const closeRetriesInFlightRef = useRef(new Set<string>());

  const serverOrderedTerminalIds = useMemo(
    () => knownSessions.map((session) => session.target.terminalId),
    [knownSessions],
  );

  useTerminalSessionReconciliation(
    threadRef,
    serverOrderedTerminalIds,
    terminalUiState.terminalIds,
    terminalMetadataLoaded,
  );

  useEffect(() => {
    if (!terminalMetadataLoaded || suppressedTerminalIds.length === 0) {
      return;
    }
    const serverTerminalIdSet = new Set(serverOrderedTerminalIds);
    for (const terminalId of suppressedTerminalIds) {
      if (!serverTerminalIdSet.has(terminalId) || closeRetriesInFlightRef.current.has(terminalId)) {
        continue;
      }
      closeRetriesInFlightRef.current.add(terminalId);
      void closeTerminalMutation({
        environmentId,
        input: { threadId, terminalId, deleteHistory: true },
      }).finally(() => {
        closeRetriesInFlightRef.current.delete(terminalId);
      });
    }
  }, [
    closeTerminalMutation,
    environmentId,
    serverOrderedTerminalIds,
    suppressedTerminalIds,
    terminalMetadataLoaded,
    threadId,
  ]);

  const terminalLabelsById = useMemo(() => {
    const next = new Map<string, string>();
    for (const session of knownSessions) {
      next.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    return next;
  }, [knownSessions]);

  const runtimeEnv = useMemo(() => projectScriptRuntimeEnv({ project: { cwd } }), [cwd]);

  const openTerminalWithRollback = useCallback(
    async (terminalId: string, input: TerminalOpenInput) => {
      const result = await openTerminal({ environmentId, input });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        storeRejectPendingTerminalOpen(threadRef, terminalId);
      }
      return result;
    },
    [environmentId, openTerminal, storeRejectPendingTerminalOpen, threadRef],
  );

  const handleNewTerminal = useCallback(() => {
    const knownIds = new Set([...terminalUiState.terminalIds, ...serverOrderedTerminalIds]);
    const nextId = nextTerminalId([...knownIds]);
    requestTerminalGeometryActivation(threadRef, nextId, "drawer");
    storeNewTerminal(threadRef, nextId);
    setLocalFocusRequestId((value) => value + 1);
    void openTerminalWithRollback(nextId, {
      threadId,
      terminalId: nextId,
      cwd,
      env: runtimeEnv,
      cols: DEFAULT_BOARD_TERMINAL_COLS,
      rows: DEFAULT_BOARD_TERMINAL_ROWS,
    });
  }, [
    cwd,
    openTerminalWithRollback,
    runtimeEnv,
    serverOrderedTerminalIds,
    storeNewTerminal,
    terminalUiState.terminalIds,
    threadId,
    threadRef,
  ]);

  const handleActiveTerminalChange = useCallback(
    (terminalId: string) => {
      storeSetActiveTerminal(threadRef, terminalId);
      setLocalFocusRequestId((value) => value + 1);
    },
    [storeSetActiveTerminal, threadRef],
  );

  const handleCloseTerminal = useCallback(
    (terminalId: string) => {
      const remaining = terminalUiState.terminalIds.filter((id) => id !== terminalId);
      void closeTerminalMutation({
        environmentId,
        input: { threadId, terminalId, deleteHistory: true },
      });
      storeCloseTerminal(threadRef, terminalId);
      if (remaining.length === 0) {
        onHide();
      } else {
        setLocalFocusRequestId((value) => value + 1);
      }
    },
    [
      closeTerminalMutation,
      environmentId,
      onHide,
      storeCloseTerminal,
      terminalUiState.terminalIds,
      threadId,
      threadRef,
    ],
  );

  const handleHeightChange = useCallback(
    (height: number) => {
      storeSetTerminalHeight(threadRef, height);
    },
    [storeSetTerminalHeight, threadRef],
  );

  const tabStripTrailing = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Hide project terminal"
            className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={onHide}
          />
        }
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipPopup side="top">Hide terminal (keeps running processes)</TooltipPopup>
    </Tooltip>
  );

  return (
    <div
      data-slot="vibe-board-terminal-drawer"
      className="shrink-0 border-t border-border/80 bg-background"
    >
      <ThreadTerminalDrawerMount
        mode="drawer"
        paneLayout="tabs"
        showPaneHeaders={false}
        allowSplit={false}
        tabStripTrailing={tabStripTrailing}
        threadRef={threadRef}
        threadId={threadId}
        cwd={cwd}
        worktreePath={null}
        runtimeEnv={runtimeEnv}
        visible
        height={terminalUiState.terminalHeight}
        terminalIds={terminalUiState.terminalIds}
        activeTerminalId={terminalUiState.activeTerminalId}
        terminalGroups={terminalUiState.terminalGroups}
        activeTerminalGroupId={terminalUiState.activeTerminalGroupId}
        terminalLabelsById={terminalLabelsById}
        focusRequestId={focusRequestId + localFocusRequestId}
        onSplitTerminal={handleNewTerminal}
        onSplitTerminalVertical={handleNewTerminal}
        onNewTerminal={handleNewTerminal}
        onActiveTerminalChange={handleActiveTerminalChange}
        onCloseTerminal={handleCloseTerminal}
        onHeightChange={handleHeightChange}
        onAddTerminalContext={() => undefined}
        keybindings={keybindings}
      />
    </div>
  );
});
