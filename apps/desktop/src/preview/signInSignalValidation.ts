const MAX_USERNAME_LENGTH = 512;
const MAX_PASSWORD_LENGTH = 4096;

export interface TrustedSignInFrame {
  readonly url?: string;
}

/**
 * Derives the trusted page origin for a guest `<webview>` sign-in IPC signal.
 *
 * Rejects subframe events, non-HTTP(S) schemes, opaque origins, and any frame
 * whose URL origin disagrees with the top-level WebContents URL. Guest-supplied
 * `origin` fields in IPC payloads are never trusted.
 */
export function resolveTrustedSignInOrigin(input: {
  readonly senderFrame: TrustedSignInFrame | null | undefined;
  readonly mainFrame: TrustedSignInFrame | null | undefined;
  readonly webContentsUrl: string;
}): string | null {
  const { senderFrame, mainFrame, webContentsUrl } = input;
  if (!senderFrame || !mainFrame || senderFrame !== mainFrame) {
    return null;
  }
  const frameUrlString = typeof senderFrame.url === "string" ? senderFrame.url : "";
  const frameUrl = URL.parse(frameUrlString);
  const pageUrl = URL.parse(webContentsUrl);
  if (!frameUrl || !pageUrl) return null;
  if (frameUrl.protocol !== "http:" && frameUrl.protocol !== "https:") return null;
  if (pageUrl.protocol !== "http:" && pageUrl.protocol !== "https:") return null;
  if (frameUrl.origin === "null" || frameUrl.origin !== pageUrl.origin) return null;
  return frameUrl.origin;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseSignInUsernamePayload(raw: unknown): { readonly username: string } | null {
  if (!isRecord(raw) || typeof raw.username !== "string") return null;
  const username = raw.username.trim();
  if (username.length === 0 || username.length > MAX_USERNAME_LENGTH) return null;
  return { username };
}

export function parseSignInAttemptPayload(
  raw: unknown,
): { readonly username: string; readonly password: string } | null {
  if (!isRecord(raw) || typeof raw.username !== "string" || typeof raw.password !== "string") {
    return null;
  }
  if (raw.username.length > MAX_USERNAME_LENGTH) return null;
  if (raw.password.length === 0 || raw.password.length > MAX_PASSWORD_LENGTH) return null;
  return { username: raw.username.trim(), password: raw.password };
}

export function parseSignInPagePayload(
  raw: unknown,
): { readonly hasPasswordField: boolean } | null {
  if (!isRecord(raw) || typeof raw.hasPasswordField !== "boolean") return null;
  return { hasPasswordField: raw.hasPasswordField };
}
