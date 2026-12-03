// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ComposerStatusRail } from "./ComposerStatusRail";

const CSS = NodeFS.readFileSync(
  NodeURL.fileURLToPath(new URL("../../index.css", import.meta.url)),
  "utf8",
);

describe("ComposerStatusRail", () => {
  it("renders one coordinated rail with named slots", () => {
    const markup = renderToStaticMarkup(
      <ComposerStatusRail
        voice={<button type="button">Voice</button>}
        usage={<button type="button">Usage</button>}
        actions={<button type="button">Tasks</button>}
      />,
    );

    expect(markup).toContain('data-chat-composer-status-rail="true"');
    expect(markup).toContain('data-chat-composer-status-slot="voice"');
    expect(markup).toContain('data-chat-composer-status-slot="usage"');
    expect(markup).toContain('data-chat-composer-status-slot="actions"');
  });

  // The rail and input bar share a measure so their centers align.
  it("spans the composer's measure rather than a width of its own", () => {
    const markup = renderToStaticMarkup(<ComposerStatusRail usage={<span>Usage</span>} />);

    expect(markup).toContain("chat-composer-measure");
    expect(markup).not.toMatch(/max-w-\w+/u);
  });

  it("centers the wrapping status chips above the usage row", () => {
    const markup = renderToStaticMarkup(
      <ComposerStatusRail
        voice={<button type="button">Voice</button>}
        actions={<button type="button">Background tasks</button>}
        usage={<button type="button">Usage</button>}
      />,
    );
    const usageIndex = markup.indexOf('data-chat-composer-status-slot="usage"');
    expect(markup.indexOf('data-chat-composer-status-slot="voice"')).toBeLessThan(usageIndex);
    expect(markup.indexOf('data-chat-composer-status-slot="actions"')).toBeLessThan(usageIndex);

    const rail = /\.chat-composer-status-rail \{[^}]*\}/u.exec(CSS)?.[0] ?? "";
    const chips =
      /\.chat-composer-status-activity,\s*\.chat-composer-status-actions \{[^}]*\}/u.exec(
        CSS,
      )?.[0] ?? "";
    expect(rail).toContain("align-items: center;");
    expect(chips).toContain("justify-content: center;");
    expect(chips).toContain("flex-wrap: wrap;");
  });

  it("renders nothing when every status is absent", () => {
    expect(renderToStaticMarkup(<ComposerStatusRail />)).toBe("");
  });
});
