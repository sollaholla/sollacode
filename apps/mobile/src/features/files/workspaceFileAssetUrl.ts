import { useAtomRefresh } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useCallback, useMemo } from "react";

import { assetEnvironment, useAssetUrl } from "../../state/assets";
import { resolveWorkspaceFilePath } from "./filePath";

const EMPTY_REFRESH_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("mobile-workspace-file-asset-url:empty"),
);

export function useWorkspaceFileAssetUrlState(props: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
}) {
  const absolutePath = useMemo(
    () =>
      props.cwd !== null && props.relativePath !== null
        ? resolveWorkspaceFilePath(props.cwd, props.relativePath)
        : null,
    [props.cwd, props.relativePath],
  );

  const resource = useMemo(
    () =>
      absolutePath !== null && props.threadId !== null
        ? {
            _tag: "workspace-file" as const,
            threadId: props.threadId,
            path: absolutePath,
          }
        : null,
    [absolutePath, props.threadId],
  );

  const uri = useAssetUrl(props.environmentId, resource);
  const refreshAtom = useAtomRefresh(
    props.environmentId !== null && resource !== null
      ? assetEnvironment.createUrl({
          environmentId: props.environmentId,
          input: { resource },
        })
      : EMPTY_REFRESH_ATOM,
  );
  const refresh = useCallback(() => {
    if (props.environmentId !== null && resource !== null) {
      refreshAtom();
    }
  }, [props.environmentId, refreshAtom, resource]);

  return { uri, refresh } as const;
}

export function useWorkspaceFileAssetUrl(props: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
}) {
  return useWorkspaceFileAssetUrlState(props).uri;
}
