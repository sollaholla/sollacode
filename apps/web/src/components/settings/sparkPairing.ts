import type { AdvertisedEndpoint } from "@t3tools/contracts";

/**
 * The QR Spark scans: `spark://pair?host=<https origin>&token=<one-time code>`.
 * A custom scheme rather than the web `/pair` link, so the iPhone camera opens
 * Spark instead of spending the one-time code on a Safari session.
 */
export function sparkPairingLink(base: string, credential: string): string {
  const query = new URLSearchParams({ host: new URL(base).origin, token: credential });
  return `spark://pair?${query.toString()}`;
}

/** The desktop's Tailscale HTTPS address, when Tailscale has verified it. */
export function sparkTailscaleBase(endpoints: ReadonlyArray<AdvertisedEndpoint>): string | null {
  for (const endpoint of endpoints) {
    if (
      !endpoint.id.startsWith("tailscale-magicdns:") ||
      endpoint.status !== "available" ||
      endpoint.compatibility.hostedHttpsApp !== "compatible"
    ) {
      continue;
    }
    try {
      const url = new URL(endpoint.httpBaseUrl);
      if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
    } catch {
      continue;
    }
  }
  return null;
}
