/**
 * Small fixes Solla applies to every web artifact page as it is served.
 *
 * Agents write these pages fast and rarely see them on a phone. One mistake
 * kept recurring even with the strongest models: a rule such as
 * `.lightbox video { display: block }` outranks the browser's own
 * `[hidden] { display: none }`, so an element the script hides with
 * `el.hidden = true` stays on screen. With a `<video>` that reads as a player
 * stuck at 0:00 that never loads, because the page never gave it a source.
 *
 * Making `hidden` win is what the page meant, and what common CSS resets do.
 * `hidden="until-found"` is left to the browser: it hides with
 * `content-visibility`, and forcing `display: none` would stop find-in-page
 * from revealing it.
 */
export const ARTIFACT_BASE_STYLE =
  '<style data-solla-artifact-base>[hidden]:not([hidden="until-found" i]){display:none!important}</style>';

const HEAD_OPEN = /<head(?:\s[^>]*)?>/iu;
const HTML_OPEN = /<html(?:\s[^>]*)?>/iu;
const DOCTYPE = /^\s*<!doctype[^>]*>/iu;

/**
 * The page with {@link ARTIFACT_BASE_STYLE} placed first in its head.
 *
 * It goes inside `<head>` when there is one, after `<html>` otherwise, and
 * never ahead of the doctype: anything before `<!doctype html>` drops the page
 * into quirks mode.
 */
export function withArtifactBaseStyle(html: string): string {
  if (html.includes("data-solla-artifact-base")) return html;
  for (const pattern of [HEAD_OPEN, HTML_OPEN, DOCTYPE]) {
    const match = pattern.exec(html);
    if (match) {
      const end = match.index + match[0].length;
      return html.slice(0, end) + ARTIFACT_BASE_STYLE + html.slice(end);
    }
  }
  return ARTIFACT_BASE_STYLE + html;
}

export function isHtmlContentType(contentType: string | undefined): boolean {
  return contentType !== undefined && /^\s*text\/html\b/iu.test(contentType);
}
