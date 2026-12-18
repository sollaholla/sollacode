import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { FitAddon } from "@xterm/addon-fit";
import { type RefObject, useCallback } from "react";
import { useLatestRef } from "~/hooks/useLatestRef";
import { isDesktopOwnedConnectionTarget } from "../../connection/desktopLocal";
import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useArtifactLinkOpener } from "../../hooks/useArtifactLinkOpener";
import { useEnvironment } from "../../state/environments";
import { previewEnvironment } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { terminalEnvironment } from "../../state/terminal";
import { useAttachedTerminalSession } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { terminalClientId } from "../../terminalClientIdentity";
import { isReportablePtyGeometry } from "../ThreadTerminalDrawer.logic";

export interface UseTerminalViewportSessionParams {
  readonly threadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath?: string | null | undefined;
  readonly runtimeEnv?: Record<string, string> | undefined;
  readonly fitAddonRef: RefObject<FitAddon | null>;
}

export function useTerminalViewportSession({
  threadRef,
  threadId,
  terminalId,
  cwd,
  worktreePath,
  runtimeEnv,
  fitAddonRef,
}: UseTerminalViewportSessionParams) {
  const environmentId = threadRef.environmentId;
  const threadEnvironment = useEnvironment(environmentId);
  const { openArtifactLink } = useArtifactLinkOpener(environmentId);
  const openArtifactLinkRef = useLatestRef(openArtifactLink);
  const openTerminalArtifactLink = useCallback(
    (url: string) => openArtifactLinkRef.current(url),
    [openArtifactLinkRef],
  );
  const isRemoteClient =
    typeof window !== "undefined" &&
    (window.desktopBridge === undefined ||
      (threadEnvironment !== null &&
        !isDesktopOwnedConnectionTarget(threadEnvironment.entry.target)));
  const remoteClientRef = useLatestRef(isRemoteClient);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    environmentId,
    serverConfig?.availableEditors ?? [],
  );
  const openInPreferredEditorRef = useLatestRef(openInPreferredEditor);
  const openTerminalPath = useCallback(
    (target: string) => openInPreferredEditorRef.current(target),
    [openInPreferredEditorRef],
  );
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const runTerminalWrite = useAtomCommand(terminalEnvironment.write, {
    reportFailure: false,
  });
  const runTerminalResize = useAtomCommand(terminalEnvironment.resize, {
    reportFailure: false,
  });
  const runTerminalOpen = useAtomCommand(terminalEnvironment.open, {
    reportFailure: false,
  });
  const terminalSession = useAttachedTerminalSession({
    environmentId,
    terminal: {
      threadId,
      terminalId,
      cwd,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(runtimeEnv ? { env: runtimeEnv } : {}),
    },
  });
  const actionsRef = useLatestRef({
    refreshTerminalSession: () => {
      terminalSession.refresh();
    },
    writeTerminal: (data: string, claimsGeometry = true) =>
      runTerminalWrite({
        environmentId,
        input: {
          threadId,
          terminalId,
          data,
          ...(claimsGeometry ? { clientId: terminalClientId() } : {}),
        },
      }),
    openTerminalSession: () => {
      const geometry = fitAddonRef.current?.proposeDimensions();
      // A pane opened mid-animation can fit a degenerate grid; spawn at the
      // default size instead and let the settled layout commit the real one.
      const usable = geometry && isReportablePtyGeometry(geometry) ? geometry : null;
      return runTerminalOpen({
        environmentId,
        input: {
          threadId,
          terminalId,
          cwd,
          worktreePath: worktreePath ?? null,
          cols: usable ? usable.cols : 80,
          rows: usable ? usable.rows : 24,
          ...(runtimeEnv ? { env: runtimeEnv } : {}),
          clientId: terminalClientId(),
        },
      });
    },
    resizeTerminal: (cols: number, rows: number, claimGeometry = false) =>
      runTerminalResize({
        environmentId,
        input: { threadId, terminalId, cols, rows, clientId: terminalClientId(), claimGeometry },
      }),
  });

  const refreshTerminalSession = useCallback(() => {
    actionsRef.current.refreshTerminalSession();
  }, [actionsRef]);
  const writeTerminal = useCallback(
    (data: string, claimsGeometry = true) => actionsRef.current.writeTerminal(data, claimsGeometry),
    [actionsRef],
  );
  const openTerminalSession = useCallback(
    () => actionsRef.current.openTerminalSession(),
    [actionsRef],
  );
  const resizeTerminal = useCallback(
    (cols: number, rows: number, claimGeometry = false) =>
      actionsRef.current.resizeTerminal(cols, rows, claimGeometry),
    [actionsRef],
  );

  return {
    environmentId,
    remoteClientRef,
    openTerminalArtifactLink,
    openTerminalPath,
    openPreview,
    terminalSession,
    refreshTerminalSession,
    writeTerminal,
    openTerminalSession,
    resizeTerminal,
  };
}

export type TerminalViewportSession = ReturnType<typeof useTerminalViewportSession>;
