/**
 * Remote control's Copy: copies what is selected on this host and reads it
 * back for the viewer.
 *
 * The host presses its own copy shortcut, so the app in front copies the way
 * it always does, and the clipboard is read once it changes. Windows and
 * Linux press Ctrl+Insert rather than Ctrl+C: a terminal takes Ctrl+C as an
 * interrupt, while Ctrl+Insert copies in terminals and ordinary text controls
 * alike. Nothing selected leaves the clipboard unchanged, and that is
 * reported as nothing copied rather than handing over what was already there.
 */
import type {
  DesktopRemoteControlCopyResult,
  DesktopRemoteControlInput,
  DesktopRemoteControlInputResult,
} from "@t3tools/contracts";

/** How long the clipboard has to change after the shortcut. */
export const REMOTE_COPY_WAIT_MS = 1_000;
const REMOTE_COPY_POLL_MS = 50;

export interface RemoteCopyHost {
  readonly platform: NodeJS.Platform;
  readonly send: (
    input: DesktopRemoteControlInput["input"],
  ) => Promise<Pick<DesktopRemoteControlInputResult, "delivered" | "blocked">>;
  readonly readClipboard: () => string;
  readonly sleep: (ms: number) => Promise<void>;
}

interface ShortcutKey {
  readonly code: string;
  readonly key: string;
}

/** The modifier and key of this host's copy shortcut. */
export function copyShortcut(platform: NodeJS.Platform): readonly [ShortcutKey, ShortcutKey] {
  return platform === "darwin"
    ? [
        { code: "MetaLeft", key: "Meta" },
        { code: "KeyC", key: "c" },
      ]
    : [
        { code: "ControlLeft", key: "Control" },
        { code: "Insert", key: "Insert" },
      ];
}

/** Cuts text to `maxChars` without leaving half of a two-unit character. */
function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(maxChars - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
}

export async function copyHostSelection(
  host: RemoteCopyHost,
  maxChars: number,
): Promise<DesktopRemoteControlCopyResult> {
  const [modifier, letter] = copyShortcut(host.platform);
  const press = (key: ShortcutKey, action: "down" | "up") =>
    host.send({ type: "key", action, code: key.code, key: key.key, repeat: false });
  const before = host.readClipboard();
  let letterDown = false;
  let pressed: Awaited<ReturnType<typeof press>>;
  try {
    pressed = await press(modifier, "down");
    if (pressed.delivered) {
      letterDown = true;
      pressed = await press(letter, "down");
    }
  } finally {
    // Release whatever went down, even if a press threw: a modifier left
    // held on the host turns every later key into a shortcut.
    if (letterDown) await press(letter, "up").catch(() => undefined);
    await press(modifier, "up").catch(() => undefined);
  }
  if (!pressed.delivered) {
    return { copied: false, text: "", ...(pressed.blocked ? { blocked: pressed.blocked } : {}) };
  }
  for (let waited = 0; waited < REMOTE_COPY_WAIT_MS; waited += REMOTE_COPY_POLL_MS) {
    await host.sleep(REMOTE_COPY_POLL_MS);
    const now = host.readClipboard();
    if (now !== before) return { copied: true, text: clip(now, maxChars) };
  }
  return { copied: false, text: "" };
}
