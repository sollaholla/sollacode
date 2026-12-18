/**
 * A host condition that suspends input without breaking anything.
 *
 * Mirrors `RemoteControlHostStatusReason` in the contracts package. Kept as a
 * plain union here because the helper protocol is process-local and must stay
 * readable from the platform scripts that produce these strings.
 */
export type RemoteInputBlockReason = "secure-desktop" | "elevated-window" | "secure-input";

const REMOTE_INPUT_BLOCK_REASONS: ReadonlySet<string> = new Set<RemoteInputBlockReason>([
  "secure-desktop",
  "elevated-window",
  "secure-input",
]);

export function asBlockReason(value: unknown): RemoteInputBlockReason | undefined {
  return typeof value === "string" && REMOTE_INPUT_BLOCK_REASONS.has(value)
    ? (value as RemoteInputBlockReason)
    : undefined;
}

export interface RemoteInputSendResult {
  /** False when the OS is currently refusing input; the event was dropped. */
  readonly delivered: boolean;
  readonly blocked?: RemoteInputBlockReason;
  /** Windows only: whether UAC still draws on the secure desktop. */
  readonly secureDesktopPrompt?: boolean;
  /** Windows only: true while the elevated SYSTEM service is driving WinSta0\Winlogon. */
  readonly secureDesktopActive?: boolean;
}

export interface RemoteInputHostState {
  readonly locked: boolean;
  readonly blocked?: RemoteInputBlockReason;
  /** Windows only: whether UAC still draws on the secure desktop. */
  readonly secureDesktopPrompt?: boolean;
  /** Windows only: true while the elevated SYSTEM service is driving WinSta0\Winlogon. */
  readonly secureDesktopActive?: boolean;
  /** Host cursor as a CSS cursor keyword ("default", "text", "none", …). */
  readonly cursor?: string;
}

export interface RemoteInputReply {
  readonly id: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly locked?: boolean;
  readonly blocked?: string;
  readonly cursor?: string;
  readonly secureDesktopPrompt?: boolean;
  readonly secureDesktopActive?: boolean;
}

export interface RemoteInputPipeSession {
  readonly writeLine: (line: string, onError: (cause: Error) => void) => void;
  readonly onLine: (handler: (line: string) => void) => void;
  readonly onClose: (handler: () => void) => void;
  readonly close: () => void;
}

export type ConnectElevatedRemoteInputPipe = () => Promise<RemoteInputPipeSession | null>;

/** Helper output crosses a process boundary; accept only cursor keywords. */
const CURSOR_SHAPE_PATTERN = /^[a-z][a-z-]{0,31}$/;

export function asCursorShape(value: unknown): string | undefined {
  return typeof value === "string" && CURSOR_SHAPE_PATTERN.test(value) ? value : undefined;
}
