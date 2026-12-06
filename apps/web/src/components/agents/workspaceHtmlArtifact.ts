/**
 * Strict CSP matching thread web artifacts: forbids outbound network fetches,
 * remote scripts/frames/objects/workers, and form submissions while allowing
 * inline styles/scripts and embedded data/blob media inside the opaque sandbox.
 */
export const WORKSPACE_HTML_ARTIFACT_CSP =
  "default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; font-src data:; img-src data: blob:; media-src data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'";

const CSP_META_TAG = `<meta http-equiv="Content-Security-Policy" content="${WORKSPACE_HTML_ARTIFACT_CSP}">`;

function escapeStyleText(css: string): string {
  return css.replace(/<\/style/giu, "<\\/style");
}

/**
 * Build the Dashboard HTML document an agent publishes as its workspace artifact.
 *
 * A complete document (`<!DOCTYPE` / `<html>`) is preserved with a strict CSP
 * meta tag injected at the start of `<head>`; a fragment is wrapped. Optional
 * CSS is neutralized against `</style>` breakouts and injected into `<head>` so
 * agents can ship a stylesheet without rewriting the markup.
 */
export function buildWorkspaceHtmlDocument(input: {
  readonly html: string;
  readonly css?: string | undefined;
}): string {
  const html = input.html.trim();
  const css = input.css?.trim() ?? "";
  const styleTag = css.length > 0 ? `<style>${escapeStyleText(css)}</style>` : "";
  if (isCompleteHtmlDocument(html)) {
    let result = html;
    if (/<head\b[^>]*>/iu.test(result)) {
      result = result.replace(/<head\b[^>]*>/iu, (open) => `${open}${CSP_META_TAG}`);
      if (styleTag.length > 0) {
        result = /<\/head>/iu.test(result)
          ? result.replace(/<\/head>/iu, `${styleTag}</head>`)
          : result.replace(/<head\b[^>]*>/iu, (open) => `${open}${styleTag}`);
      }
      return result;
    }
    if (/<html\b[^>]*>/iu.test(result)) {
      return result.replace(
        /<html\b[^>]*>/iu,
        (open) => `${open}<head>${CSP_META_TAG}${styleTag}</head>`,
      );
    }
    // Malformed `<!DOCTYPE ...>` without `<html>` or `<head>`: still enforce CSP before any body markup.
    return result.replace(
      /<!DOCTYPE[^>]*>/iu,
      (doctype) => `${doctype}<head>${CSP_META_TAG}${styleTag}</head>`,
    );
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
