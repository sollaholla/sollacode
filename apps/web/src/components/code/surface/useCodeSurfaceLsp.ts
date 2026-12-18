import type {
  CodeDiagnostic,
  CodeLspStatusResult,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type {
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from "@codemirror/autocomplete";
import type { Diagnostic } from "@codemirror/lint";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLatestRef } from "~/hooks/useLatestRef";
import { codeIdeRpc } from "~/state/code";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import type { CodeLanguageSpec } from "../languageRegistry";
import {
  type CodeDiagnosticItem,
  EMPTY_DIAGNOSTICS,
  EMPTY_DIAGNOSTIC_ITEMS,
  toCodeMirrorDiagnostics,
} from "./codeSurfaceUtils";

export interface UseCodeSurfaceLspOptions {
  readonly environmentId: EnvironmentId;
  readonly effectiveCwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly activeTabPath: string | null;
  readonly isBinary: boolean;
  readonly hasFileData: boolean;
  readonly activeContents: string;
  readonly activeLanguageSpec: CodeLanguageSpec;
  readonly onClearSelectedRevision: () => void;
  readonly openFileAction: (
    threadRef: ScopedThreadRef,
    relativePath: string,
    reveal?: { line?: number; column?: number },
  ) => void;
}

export interface UseCodeSurfaceLspResult {
  readonly lspStatusData: CodeLspStatusResult | null;
  readonly lspEngineLabel: string;
  readonly diagnosticsItems: ReadonlyArray<CodeDiagnosticItem>;
  readonly editorDiagnostics: ReadonlyArray<Diagnostic>;
  readonly lspCompletionSource: CompletionSource | null;
  readonly lspHoverProvider: ((line: number, column: number) => Promise<string | null>) | null;
  readonly handleGoToDefinition: (line: number, column: number) => void;
  readonly clearDiagnosticsForPrefix: (targetPath: string) => void;
  readonly resetLspDiagnostics: () => void;
}

export function useCodeSurfaceLsp({
  environmentId,
  effectiveCwd,
  threadRef,
  activeTabPath,
  isBinary,
  hasFileData,
  activeContents,
  activeLanguageSpec,
  onClearSelectedRevision,
  openFileAction,
}: UseCodeSurfaceLspOptions): UseCodeSurfaceLspResult {
  const lspStatusQuery = useEnvironmentQuery(
    codeIdeRpc.lspStatus({
      environmentId,
      input: {
        cwd: effectiveCwd,
        ...(activeTabPath ? { languageId: activeLanguageSpec.lspLanguageId } : {}),
      },
    }),
  );
  const lspSyncDocumentCmd = useAtomCommand(codeIdeRpc.lspSyncDocument, { reportFailure: false });
  const lspCompleteCmd = useAtomCommand(codeIdeRpc.lspComplete, { reportFailure: false });
  const lspHoverCmd = useAtomCommand(codeIdeRpc.lspHover, { reportFailure: false });
  const lspDefinitionCmd = useAtomCommand(codeIdeRpc.lspDefinition, { reportFailure: false });

  const [lspDiagnosticsByPath, setLspDiagnosticsByPath] = useState<
    ReadonlyMap<string, ReadonlyArray<CodeDiagnostic>>
  >(() => new Map());
  const [liveLspEngine, setLiveLspEngine] = useState<string | null>(null);
  const docVersionRef = useRef(1);
  const activeContentsRef = useRef(activeContents);
  const effectiveCwdRef = useLatestRef(effectiveCwd);

  useEffect(() => {
    activeContentsRef.current = activeContents;
  }, [activeContents]);

  useEffect(() => {
    setLiveLspEngine(null);
  }, [activeLanguageSpec.id, activeTabPath, effectiveCwd]);

  useEffect(() => {
    if (!activeTabPath || isBinary || !hasFileData) return;
    if (activeLanguageSpec.id === "plaintext") {
      setLiveLspEngine("Basic");
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const version = docVersionRef.current++;
      void lspSyncDocumentCmd({
        environmentId,
        input: {
          cwd: effectiveCwd,
          relativePath: activeTabPath,
          languageId: activeLanguageSpec.lspLanguageId,
          contents: activeContents,
          version,
        },
      }).then((result) => {
        if (cancelled || result._tag !== "Success") return;
        setLiveLspEngine(result.value.engine);
        setLspDiagnosticsByPath((prev) => {
          const next = new Map(prev);
          if (result.value.diagnostics.length === 0) next.delete(activeTabPath);
          else next.set(activeTabPath, result.value.diagnostics);
          return next;
        });
      });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    activeContents,
    activeLanguageSpec.id,
    activeLanguageSpec.lspLanguageId,
    activeTabPath,
    effectiveCwd,
    environmentId,
    hasFileData,
    isBinary,
    lspSyncDocumentCmd,
  ]);

  const diagnosticsItems = useMemo<ReadonlyArray<CodeDiagnosticItem>>(() => {
    if (lspDiagnosticsByPath.size === 0) return EMPTY_DIAGNOSTIC_ITEMS;
    const all: CodeDiagnosticItem[] = [];
    for (const [filePath, list] of lspDiagnosticsByPath.entries()) {
      for (const d of list) {
        all.push({
          filePath,
          line: d.line,
          column: d.column,
          endLine: d.endLine,
          endColumn: d.endColumn,
          severity: d.severity,
          message: d.message,
          ...(d.source ? { source: d.source } : {}),
        });
      }
    }
    return all;
  }, [lspDiagnosticsByPath]);

  const activeFileRawDiagnostics = activeTabPath
    ? lspDiagnosticsByPath.get(activeTabPath)
    : undefined;
  const editorDiagnostics = useMemo<ReadonlyArray<Diagnostic>>(() => {
    if (!activeFileRawDiagnostics || activeFileRawDiagnostics.length === 0) {
      return EMPTY_DIAGNOSTICS;
    }
    return toCodeMirrorDiagnostics(activeContents, activeFileRawDiagnostics);
  }, [activeContents, activeFileRawDiagnostics]);

  const lspEngineLabel = liveLspEngine ?? lspStatusQuery.data?.activeEngine ?? "Basic";

  const lspCompletionSource = useMemo<CompletionSource | null>(() => {
    if (!activeTabPath || isBinary || activeLanguageSpec.id === "plaintext") return null;
    const lspLanguageId = activeLanguageSpec.lspLanguageId;
    return async (context: CompletionContext): Promise<CompletionResult | null> => {
      const word = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$]*/);
      const lineObj = context.state.doc.lineAt(context.pos);
      const beforeCursor = lineObj.text.slice(0, context.pos - lineObj.from);
      const isTrigger = beforeCursor.endsWith(".") || beforeCursor.endsWith("::");
      if (!context.explicit && !isTrigger && (!word || word.to - word.from < 2)) {
        return null;
      }
      const res = await lspCompleteCmd({
        environmentId,
        input: {
          cwd: effectiveCwd,
          relativePath: activeTabPath,
          languageId: lspLanguageId,
          contents: context.state.doc.toString(),
          line: lineObj.number,
          column: context.pos - lineObj.from + 1,
        },
      });
      if (res._tag !== "Success" || res.value.items.length === 0) return null;
      return {
        from: word ? word.from : context.pos,
        options: res.value.items.map((item) => ({
          label: item.label,
          type: item.kind,
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.documentation ? { info: item.documentation } : {}),
          ...(item.insertText ? { apply: item.insertText } : {}),
          boost: 10,
        })),
        validFor: /^[A-Za-z0-9_$]*$/,
      };
    };
  }, [
    activeLanguageSpec.id,
    activeLanguageSpec.lspLanguageId,
    activeTabPath,
    effectiveCwd,
    environmentId,
    isBinary,
    lspCompleteCmd,
  ]);

  const lspHoverProvider = useMemo(
    () =>
      activeTabPath && !isBinary && activeLanguageSpec.id !== "plaintext"
        ? async (line: number, column: number): Promise<string | null> => {
            const res = await lspHoverCmd({
              environmentId,
              input: {
                cwd: effectiveCwd,
                relativePath: activeTabPath,
                languageId: activeLanguageSpec.lspLanguageId,
                contents: activeContentsRef.current,
                line,
                column,
              },
            });
            return res._tag === "Success" ? res.value.contents : null;
          }
        : null,
    [
      activeLanguageSpec.id,
      activeLanguageSpec.lspLanguageId,
      activeTabPath,
      effectiveCwd,
      environmentId,
      isBinary,
      lspHoverCmd,
    ],
  );

  const handleGoToDefinition = useCallback(
    (line: number, column: number) => {
      if (!activeTabPath || isBinary || activeLanguageSpec.id === "plaintext") return;
      const requestCwd = effectiveCwd;
      void lspDefinitionCmd({
        environmentId,
        input: {
          cwd: requestCwd,
          relativePath: activeTabPath,
          languageId: activeLanguageSpec.lspLanguageId,
          contents: activeContentsRef.current,
          line,
          column,
        },
      }).then((res) => {
        if (effectiveCwdRef.current !== requestCwd) return;
        if (res._tag !== "Success" || res.value.locations.length === 0) return;
        const target = res.value.locations[0]!;
        onClearSelectedRevision();
        openFileAction(threadRef, target.relativePath, {
          line: target.line,
          column: target.column,
        });
      });
    },
    [
      activeLanguageSpec.id,
      activeLanguageSpec.lspLanguageId,
      activeTabPath,
      effectiveCwd,
      effectiveCwdRef,
      environmentId,
      isBinary,
      lspDefinitionCmd,
      onClearSelectedRevision,
      openFileAction,
      threadRef,
    ],
  );

  const clearDiagnosticsForPrefix = useCallback((targetPath: string) => {
    setLspDiagnosticsByPath((current) => {
      let changed = false;
      const next = new Map(current);
      for (const key of current.keys()) {
        if (key === targetPath || key.startsWith(`${targetPath}/`)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);

  const resetLspDiagnostics = useCallback(() => {
    setLspDiagnosticsByPath(new Map());
  }, []);

  return {
    lspStatusData: lspStatusQuery.data ?? null,
    lspEngineLabel,
    diagnosticsItems,
    editorDiagnostics,
    lspCompletionSource,
    lspHoverProvider,
    handleGoToDefinition,
    clearDiagnosticsForPrefix,
    resetLspDiagnostics,
  };
}
