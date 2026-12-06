/**
 * Strict CSP matching thread web artifacts: forbids outbound network fetches,
 * remote scripts/frames/objects/workers, and form submissions while allowing
 * inline styles/scripts and embedded data/blob media inside the opaque sandbox.
 */
export const WORKSPACE_HTML_ARTIFACT_CSP =
  "default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; font-src data:; img-src data: blob:; media-src data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'";

const CSP_META_TAG = `<meta http-equiv="Content-Security-Policy" content="${WORKSPACE_HTML_ARTIFACT_CSP}">`;
const LEADING_DOCTYPE_RE = /^\s*<!DOCTYPE[^>]*>/iu;

function escapeStyleText(css: string): string {
  return css.replace(/<\/style/giu, "<\\/style");
}

/**
 * Build the Dashboard HTML document an agent publishes as its workspace artifact.
 *
 * Security-critical: never search inside untrusted HTML for `<head>` to place
 * the CSP `<meta>` tag (comments like `<!-- <head> -->` or pre-`<head>`
 * `<script>` tags would bypass regex placement). Instead, strip any leading
 * doctype and unconditionally prepend a standards-mode `<head>` containing the
 * CSP `<meta>` tag (and neutralized optional CSS) before every untrusted byte.
 * HTML5 tree construction activates the leading CSP before parsing any later
 * `<html>`, `<head>`, comment, or `<script>` in the document.
 */
export function buildWorkspaceHtmlDocument(input: {
  readonly html: string;
  readonly css?: string | undefined;
}): string {
  const html = input.html.trim();
  const css = input.css?.trim() ?? "";
  const styleTag = css.length > 0 ? `<style>${escapeStyleText(css)}</style>` : "";
  if (isCompleteHtmlDocument(html)) {
    const bodyWithoutLeadingDoctype = html.replace(LEADING_DOCTYPE_RE, "").trimStart();
    return [
      "<!DOCTYPE html>",
      `<head><meta charset="utf-8">${CSP_META_TAG}${styleTag}</head>`,
      bodyWithoutLeadingDoctype,
    ].join("");
  }
  return [
    "<!DOCTYPE html>",
    `<html><head><meta charset="utf-8">${CSP_META_TAG}`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    styleTag,
    "</head><body>",
    html,
    "</body></html>",
  ].join("");
}

export function isCompleteHtmlDocument(html: string): boolean {
  return /<!DOCTYPE/iu.test(html) || /<html[\s>]/iu.test(html);
}
