import * as Option from "effect/Option";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import type { SourceControlProviderDiscoveryItem } from "@t3tools/contracts";

import { DiscoveryItemRow } from "./SourceControlSettings";

function providerItem(
  overrides: Partial<SourceControlProviderDiscoveryItem> = {},
): SourceControlProviderDiscoveryItem {
  return {
    kind: "bitbucket",
    label: "Bitbucket",
    executable: "bitbucket",
    status: "available",
    version: Option.none(),
    installHint: "Configure Bitbucket credentials.",
    detail: Option.some("Set T3CODE_BITBUCKET_EMAIL to authenticate."),
    auth: {
      status: "unauthenticated",
      account: Option.none(),
      host: Option.none(),
      detail: Option.none(),
    },
    ...overrides,
  };
}

describe("SourceControlSettings DiscoveryItemRow", () => {
  it("labels an installed-but-unauthenticated provider as Installed rather than Not installed", () => {
    const markup = renderToStaticMarkup(<DiscoveryItemRow item={providerItem()} />);
    expect(markup).toContain("Not authenticated");
    expect(markup).toContain(">Installed<");
    expect(markup).not.toContain(">Not installed<");
  });

  it("labels an authenticated available provider as Available", () => {
    const markup = renderToStaticMarkup(
      <DiscoveryItemRow
        item={providerItem({
          auth: {
            status: "authenticated",
            account: Option.some("acme-bot"),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          },
        })}
      />,
    );
    expect(markup).toContain("Authenticated");
    expect(markup).toContain(">Available<");
  });

  it("labels a missing provider CLI as Not installed", () => {
    const markup = renderToStaticMarkup(
      <DiscoveryItemRow
        item={providerItem({
          status: "missing",
          auth: {
            status: "unknown",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        })}
      />,
    );
    expect(markup).toContain(">Not installed<");
  });
});
