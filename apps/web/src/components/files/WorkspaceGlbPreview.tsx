import { useAtomRefresh } from "@effect/atom-react";
import { holdArtifactUrl, type HeldArtifactUrl } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { useAssetUrlState, withAssetRevision } from "~/assets/assetUrls";
import { Button } from "~/components/ui/button";
import { assetEnvironment } from "~/state/assets";

const LazyGlbViewerSurface = lazy(() => import("./glb/GlbViewerSurface"));

export function WorkspaceGlbPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly canOpenInDefaultApp?: boolean | undefined;
  readonly onOpenInDefaultApp?: (() => void) | undefined;
  readonly onMissing?: (() => void) | undefined;
}) {
  const [urlRevision, setUrlRevision] = useState(0);
  const [heldUrl, setHeldUrl] = useState<HeldArtifactUrl | null>(null);
  const resource = useMemo(
    () => ({
      _tag: "workspace-file" as const,
      threadId: props.threadRef.threadId,
      path: props.absolutePath,
    }),
    [props.absolutePath, props.threadRef.threadId],
  );
  const assetUrl = useAssetUrlState(props.environmentId, resource);
  const refreshAssetUrl = useAtomRefresh(
    assetEnvironment.createUrl({
      environmentId: props.environmentId,
      input: { resource },
    }),
  );

  // Hold the active signed URL across background 30-minute token refreshes so
  // an open 3D viewport does not re-download or reset the camera angle.
  const nextUrl = assetUrl._tag === "Success" ? assetUrl.url : null;
  const nextExpiresAt = assetUrl._tag === "Success" ? assetUrl.expiresAt : 0;
  const nextBaseUrl = assetUrl._tag === "Success" ? assetUrl.baseUrl : null;
  const scope = `${props.environmentId}\u0000${props.absolutePath}\u0000${nextBaseUrl ?? ""}\u0000${urlRevision}`;

  useEffect(() => {
    if (nextUrl === null) return;
    const candidate: HeldArtifactUrl = {
      url: nextUrl,
      expiresAt: nextExpiresAt,
      scope,
    };
    setHeldUrl((current) => {
      const kept = holdArtifactUrl(current, candidate, Date.now());
      return kept === current ? current : candidate;
    });
  }, [nextExpiresAt, nextUrl, scope]);

  const missing = assetUrl._tag === "Failure" && assetUrl.notFound === true;
  useEffect(() => {
    if (missing) props.onMissing?.();
  }, [missing, props.onMissing]);

  const handleRetryUrl = useCallback(() => {
    setHeldUrl(null);
    refreshAssetUrl();
    setUrlRevision((n) => n + 1);
  }, [refreshAssetUrl]);

  const fileName = props.relativePath.split(/[\\/]/).at(-1) ?? props.relativePath;

  if (assetUrl._tag === "Failure") {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {assetUrl.notFound
            ? "This GLB file could not be found on the host."
            : "Unable to resolve a download link for this GLB."}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" variant="outline" onClick={handleRetryUrl}>
            <RefreshCw className="size-3.5" />
            Retry
          </Button>
          {props.canOpenInDefaultApp && props.onOpenInDefaultApp ? (
            <Button size="sm" variant="outline" onClick={props.onOpenInDefaultApp}>
              Open in default app
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const activeUrl = heldUrl?.scope === scope ? heldUrl.url : nextUrl;
  if (activeUrl === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <LoaderCircle className="size-5 animate-spin" />
      </div>
    );
  }

  const effectiveUrl =
    urlRevision === 0 ? activeUrl : withAssetRevision(activeUrl, `retry-${urlRevision}`);

  return (
    <Suspense
      fallback={
        <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
          <LoaderCircle className="size-5 animate-spin" />
        </div>
      }
    >
      <LazyGlbViewerSurface
        key={props.absolutePath}
        assetUrl={effectiveUrl}
        fileName={fileName}
        relativePath={props.relativePath}
        onOpenInDefaultApp={props.canOpenInDefaultApp ? props.onOpenInDefaultApp : undefined}
        onRetryAssetUrl={handleRetryUrl}
        onMissing={props.onMissing}
      />
    </Suspense>
  );
}
