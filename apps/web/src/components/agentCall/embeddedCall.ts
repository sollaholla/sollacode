const isOn = (value: unknown) => value === true || value === "1" || value === 1;

/**
 * Whether this is the call page hosted inside a phone app (Solla Code's or
 * Spark): `/call/…?embedded=1`. That page shows only the call, so app-wide
 * toasts stay off it.
 */
export function isEmbeddedCallPage(pathname: string, search: { readonly embedded?: unknown }) {
  return pathname.startsWith("/call/") && isOn(search.embedded);
}

/** The embedded page answers a ringing call once with `answer=1`. */
export function answersOnOpen(search: { readonly embedded?: unknown; readonly answer?: unknown }) {
  return isOn(search.embedded) && isOn(search.answer);
}
