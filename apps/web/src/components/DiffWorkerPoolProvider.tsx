import { WorkerPoolContextProvider, useWorkerPool } from "@pierre/diffs/react";
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import * as Schema from "effect/Schema";
import { useEffect, useMemo, type ReactNode } from "react";
import { useTheme } from "../hooks/useTheme";
import type { DiffThemeName } from "../lib/diffRendering";
import { useLatestRef } from "~/hooks/useLatestRef";

export class DiffWorkerError extends Schema.TaggedErrorClass<DiffWorkerError>()("DiffWorkerError", {
  operation: Schema.Literals(["create-worker", "get-render-options", "set-render-options"]),
  themeName: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Diff worker operation ${this.operation} failed for theme ${this.themeName}.`;
  }
}

function DiffWorkerThemeSync({ themeName }: { themeName: DiffThemeName }) {
  const workerPool = useWorkerPool();

  useEffect(() => {
    if (!workerPool) {
      return;
    }

    let operation: DiffWorkerError["operation"] = "get-render-options";
    void (async () => {
      try {
        const current = workerPool.getDiffRenderOptions();
        if (current.theme === themeName) {
          return;
        }

        operation = "set-render-options";
        await workerPool.setRenderOptions({
          ...current,
          theme: themeName,
        });
      } catch (cause) {
        console.error(new DiffWorkerError({ operation, themeName, cause }));
      }
    })();
  }, [themeName, workerPool]);

  return null;
}

export function DiffWorkerPoolProvider({ children }: { children?: ReactNode }) {
  const { diffThemeName } = useTheme();
  const diffThemeNameRef = useLatestRef(diffThemeName);
  const isCoarsePointer = useMemo(
    () =>
      typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true,
    [],
  );
  const workerPoolSize = useMemo(() => {
    if (isCoarsePointer) {
      return 1;
    }
    const cores =
      typeof navigator === "undefined" ? 4 : Math.max(1, navigator.hardwareConcurrency || 4);
    return Math.max(2, Math.min(6, Math.floor(cores / 2)));
  }, [isCoarsePointer]);

  const poolOptions = useMemo(
    () => ({
      workerFactory: () => {
        try {
          return new DiffsWorker();
        } catch (cause) {
          throw new DiffWorkerError({
            operation: "create-worker",
            themeName: diffThemeNameRef.current,
            cause,
          });
        }
      },
      poolSize: workerPoolSize,
      totalASTLRUCacheSize: isCoarsePointer ? 64 : 240,
    }),
    [isCoarsePointer, workerPoolSize],
  );

  const highlighterOptions = useMemo(
    () => ({
      theme: diffThemeName,
      tokenizeMaxLineLength: 1_000,
      useTokenTransformer: true,
    }),
    [diffThemeName],
  );

  return (
    <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
      <DiffWorkerThemeSync themeName={diffThemeName} />
      {children}
    </WorkerPoolContextProvider>
  );
}
