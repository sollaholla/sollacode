import { useEffect, useState, type ReactNode } from "react";

export function isSameOriginOrBlobPdfUrl(url: string, currentOrigin: string): boolean {
  if (url.startsWith("blob:")) return true;
  try {
    return new URL(url, currentOrigin).origin === currentOrigin;
  } catch {
    return false;
  }
}

/**
 * Renders an inline PDF `<object>` whose `data` URL always satisfies a strict
 * `object-src 'self' blob:` CSP. Same-origin and `blob:` URLs pass straight
 * through with zero memory copy; cross-origin remote environment URLs are
 * fetched into a revocable same-origin `blob:` URL.
 */
export function InlinePdfObject({
  url,
  className,
  ariaLabel,
  loadingFallback,
  children,
}: {
  readonly url: string;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly loadingFallback?: ReactNode;
  readonly children: ReactNode;
}) {
  const currentOrigin = typeof window === "undefined" ? "http://localhost" : window.location.origin;
  const direct = isSameOriginOrBlobPdfUrl(url, currentOrigin);
  const [blobState, setBlobState] = useState<{
    readonly sourceUrl: string;
    readonly blobUrl: string | null;
    readonly failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (direct) return;
    const controller = new AbortController();
    let createdBlobUrl: string | null = null;
    let active = true;

    void fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const blob = await response.blob();
        const pdfBlob =
          blob.type === "application/pdf" ? blob : new Blob([blob], { type: "application/pdf" });
        createdBlobUrl = URL.createObjectURL(pdfBlob);
        if (!active) {
          URL.revokeObjectURL(createdBlobUrl);
          createdBlobUrl = null;
          return;
        }
        setBlobState({ sourceUrl: url, blobUrl: createdBlobUrl, failed: false });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        setBlobState({ sourceUrl: url, blobUrl: null, failed: true });
      });

    return () => {
      active = false;
      controller.abort();
      if (createdBlobUrl !== null) {
        URL.revokeObjectURL(createdBlobUrl);
      }
    };
  }, [direct, url]);

  if (direct) {
    return (
      <object data={url} type="application/pdf" aria-label={ariaLabel} className={className}>
        {children}
      </object>
    );
  }

  const current = blobState?.sourceUrl === url ? blobState : null;
  if (current === null) {
    return <>{loadingFallback ?? null}</>;
  }
  if (current.failed || current.blobUrl === null) {
    return <>{children}</>;
  }

  return (
    <object
      data={current.blobUrl}
      type="application/pdf"
      aria-label={ariaLabel}
      className={className}
    >
      {children}
    </object>
  );
}
