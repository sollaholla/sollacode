import { describe, expect, it } from "vite-plus/test";

import { ARTIFACT_BASE_STYLE, isHtmlContentType, withArtifactBaseStyle } from "./artifactHtml.ts";

describe("withArtifactBaseStyle", () => {
  it("goes first inside head, after the doctype", () => {
    const page =
      '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body></body></html>';
    expect(withArtifactBaseStyle(page)).toBe(
      `<!doctype html><html lang="en"><head>${ARTIFACT_BASE_STYLE}<meta charset="utf-8"></head><body></body></html>`,
    );
  });

  it("does not mistake <header> for <head>", () => {
    const page = "<!DOCTYPE html><html><body><header>Top</header></body></html>";
    expect(withArtifactBaseStyle(page)).toBe(
      `<!DOCTYPE html><html>${ARTIFACT_BASE_STYLE}<body><header>Top</header></body></html>`,
    );
  });

  it("never lands ahead of the doctype", () => {
    expect(withArtifactBaseStyle("<!doctype html><p>hi</p>")).toBe(
      `<!doctype html>${ARTIFACT_BASE_STYLE}<p>hi</p>`,
    );
    expect(withArtifactBaseStyle("<p>hi</p>")).toBe(`${ARTIFACT_BASE_STYLE}<p>hi</p>`);
  });

  it("is added once", () => {
    const once = withArtifactBaseStyle("<html><head></head></html>");
    expect(withArtifactBaseStyle(once)).toBe(once);
  });

  it("makes hidden win but leaves until-found to the browser", () => {
    expect(ARTIFACT_BASE_STYLE).toContain(
      '[hidden]:not([hidden="until-found" i]){display:none!important}',
    );
  });
});

describe("isHtmlContentType", () => {
  it("matches HTML only", () => {
    expect(isHtmlContentType("text/html; charset=utf-8")).toBe(true);
    expect(isHtmlContentType("text/css")).toBe(false);
    expect(isHtmlContentType(undefined)).toBe(false);
  });
});
