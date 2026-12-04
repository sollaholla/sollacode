import type {
  EnvironmentId,
  PreviewOpenInput,
  PreviewSessionSnapshot,
  PreviewSimulatorMeta,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

import {
  applyPreviewServerSnapshot,
  rememberPreviewUrl,
  updatePreviewServerSnapshot,
} from "~/previewStateStore";

interface OpenPreviewSessionInput<E> {
  openPreview: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewOpenInput;
  }) => Promise<AtomCommandResult<PreviewSessionSnapshot, E>>;
  threadRef: ScopedThreadRef;
  url?: string;
  simulator?: PreviewSimulatorMeta;
  opener?: PreviewOpenInput["opener"];
}

export async function openPreviewSession<E>(
  input: OpenPreviewSessionInput<E>,
): Promise<AtomCommandResult<PreviewSessionSnapshot, E>> {
  const result = await input.openPreview({
    environmentId: input.threadRef.environmentId,
    input: {
      threadId: input.threadRef.threadId,
      ...(input.url === undefined ? {} : { url: input.url }),
      ...(input.simulator === undefined ? {} : { simulator: input.simulator }),
      ...(input.opener === undefined ? {} : { opener: input.opener }),
    },
  });
  if (result._tag === "Failure") {
    return result;
  }
  const snapshot: PreviewSessionSnapshot =
    input.simulator !== undefined && result.value.simulator === undefined
      ? { ...result.value, simulator: input.simulator }
      : result.value;
  if (input.opener?.foreground === false) updatePreviewServerSnapshot(input.threadRef, snapshot);
  else applyPreviewServerSnapshot(input.threadRef, snapshot);
  if (
    input.url !== undefined &&
    input.simulator === undefined &&
    snapshot.simulator === undefined
  ) {
    rememberPreviewUrl(
      input.threadRef,
      snapshot.navStatus._tag === "Idle" ? input.url : snapshot.navStatus.url,
    );
  }
  return { ...result, value: snapshot };
}
