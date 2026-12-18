// @effect-diagnostics nodeBuiltinImport:off - A long-lived native input helper needs bidirectional stdio and per-command acknowledgements.
// @effect-diagnostics globalTimers:off globalDate:off - Each native input acknowledgement has a short transport timeout and pipe reconnect backoff.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import type { DesktopRemoteControlInput } from "@t3tools/contracts";

import {
  connectDefaultWindowsElevatedPipe,
  ELEVATED_PIPE_MISS_BACKOFF_MS,
  ELEVATED_PIPE_RETRY_BACKOFF_MS,
} from "./elevatedPipe.ts";
import { remoteInputCommand } from "./helperProcess.ts";
import {
  asBlockReason,
  asCursorShape,
  type ConnectElevatedRemoteInputPipe,
  type RemoteInputHostState,
  type RemoteInputPipeSession,
  type RemoteInputReply,
  type RemoteInputSendResult,
} from "./protocol.ts";

interface PendingCommand {
  readonly resolve: (reply: RemoteInputReply) => void;
  readonly reject: (cause: Error) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

export class RemoteInputController {
  private child: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  private childStartAttempt: Promise<NodeChildProcess.ChildProcessWithoutNullStreams> | null = null;
  private elevatedPipe: RemoteInputPipeSession | null = null;
  private elevatedConnectAttempt: Promise<RemoteInputPipeSession | null> | null = null;
  private elevatedRetryAfterMs = 0;
  private secureDesktopActive = false;
  private nextCommandId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private stderrTail = "";
  private readonly platform: NodeJS.Platform;
  private readonly connectElevatedPipe: ConnectElevatedRemoteInputPipe | null;

  constructor(
    platform: NodeJS.Platform,
    options: { readonly connectElevatedPipe?: ConnectElevatedRemoteInputPipe | null } = {},
  ) {
    this.platform = platform;
    this.connectElevatedPipe =
      options.connectElevatedPipe !== undefined
        ? options.connectElevatedPipe
        : platform === "win32"
          ? connectDefaultWindowsElevatedPipe
          : null;
  }

  /** True when the Windows elevated SYSTEM worker is currently driving WinSta0\Winlogon. */
  get isSecureDesktopActive(): boolean {
    return this.secureDesktopActive;
  }

  /**
   * Injects one event, reporting rather than throwing when the OS is refusing
   * input.
   *
   * A UAC prompt, the lock screen, or an elevated foreground window all make
   * injection impossible for as long as they are up, and all of them clear on
   * their own. Surfacing that as a value keeps callers from mistaking a normal,
   * self-healing condition for a broken session.
   */
  async send(input: DesktopRemoteControlInput["input"]): Promise<RemoteInputSendResult> {
    const reply = await this.sendCommand({ kind: "input", input });
    this.secureDesktopActive = reply.secureDesktopActive === true;
    const blocked = asBlockReason(reply.blocked);
    if (!blocked) {
      return {
        delivered: true,
        ...(typeof reply.secureDesktopActive === "boolean"
          ? { secureDesktopActive: reply.secureDesktopActive }
          : {}),
      };
    }
    return {
      delivered: false,
      blocked,
      ...(typeof reply.secureDesktopPrompt === "boolean"
        ? { secureDesktopPrompt: reply.secureDesktopPrompt }
        : {}),
      ...(typeof reply.secureDesktopActive === "boolean"
        ? { secureDesktopActive: reply.secureDesktopActive }
        : {}),
    };
  }

  async probe(): Promise<void> {
    await this.sendCommand({ kind: "reset" });
  }

  async reset(): Promise<void> {
    if (!this.elevatedPipe && (!this.child || this.child.exitCode !== null)) return;
    await this.sendCommand({ kind: "reset" });
  }

  /**
   * Whether the host's cursor is currently captured by some app.
   *
   * Rides the already-running helper rather than spawning anything: the
   * controller polls this while a session is live, and a per-poll process
   * launch would cost more than the frame it is attached to.
   */
  async readPointerLock(): Promise<boolean> {
    return (await this.readHostState()).locked;
  }

  /**
   * Cursor capture and input availability in one round trip.
   *
   * The poll that already runs for pointer lock is also the only thing still
   * talking to the host while input is blocked, so it carries the recovery
   * signal — an idle session would otherwise never notice the UAC prompt being
   * dismissed.
   */
  async readHostState(): Promise<RemoteInputHostState> {
    const reply = await this.sendCommand({ kind: "cursor" });
    this.secureDesktopActive = reply.secureDesktopActive === true;
    const blocked = asBlockReason(reply.blocked);
    const cursor = asCursorShape(reply.cursor);
    return {
      locked: reply.locked === true,
      ...(blocked ? { blocked } : {}),
      ...(cursor ? { cursor } : {}),
      ...(typeof reply.secureDesktopPrompt === "boolean"
        ? { secureDesktopPrompt: reply.secureDesktopPrompt }
        : {}),
      ...(typeof reply.secureDesktopActive === "boolean"
        ? { secureDesktopActive: reply.secureDesktopActive }
        : {}),
    };
  }

  async dispose(): Promise<void> {
    const pipe = this.elevatedPipe;
    const child = this.child;
    this.secureDesktopActive = false;
    if (pipe || child) {
      await this.reset().catch(() => undefined);
    }
    if (pipe) {
      this.elevatedPipe = null;
      pipe.close();
    }
    if (child) {
      child.stdin.end();
      child.kill();
      if (this.child === child) this.child = null;
    }
  }

  private handleReplyLine(line: string): void {
    let reply: RemoteInputReply;
    try {
      reply = JSON.parse(line) as RemoteInputReply;
    } catch {
      return;
    }
    const pending = this.pending.get(reply.id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pending.delete(reply.id);
    if (reply.ok) pending.resolve(reply);
    else pending.reject(new Error(reply.error?.trim() || "The host rejected remote input."));
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private async ensureElevatedPipe(): Promise<RemoteInputPipeSession | null> {
    if (this.elevatedPipe) return this.elevatedPipe;
    if (!this.connectElevatedPipe) return null;
    if (Date.now() < this.elevatedRetryAfterMs) return null;
    if (this.elevatedConnectAttempt) return this.elevatedConnectAttempt;

    const connect = this.connectElevatedPipe;
    const attempt: Promise<RemoteInputPipeSession | null> = (async () => {
      try {
        const session = await connect();
        if (!session) {
          this.elevatedRetryAfterMs = Date.now() + ELEVATED_PIPE_MISS_BACKOFF_MS;
          return null;
        }
        // Release any fallback child once the elevated SYSTEM session is ready so
        // pressed-key state never splits across two helpers.
        const oldChild = this.child;
        if (oldChild && oldChild.exitCode === null) {
          this.child = null;
          try {
            oldChild.stdin.end();
            oldChild.kill();
          } catch {
            // Best-effort teardown of fallback child.
          }
        }
        this.elevatedPipe = session;
        session.onLine((line) => this.handleReplyLine(line));
        session.onClose(() => {
          if (this.elevatedPipe !== session) return;
          this.elevatedPipe = null;
          this.secureDesktopActive = false;
          this.elevatedRetryAfterMs = Date.now() + ELEVATED_PIPE_RETRY_BACKOFF_MS;
          this.rejectAllPending(new Error("The elevated remote-input helper disconnected."));
        });
        return session;
      } catch {
        this.elevatedRetryAfterMs = Date.now() + ELEVATED_PIPE_MISS_BACKOFF_MS;
        return null;
      }
    })();

    this.elevatedConnectAttempt = attempt;
    void attempt.finally(() => {
      if (this.elevatedConnectAttempt === attempt) {
        this.elevatedConnectAttempt = null;
      }
    });
    return attempt;
  }

  private async ensureChild(): Promise<NodeChildProcess.ChildProcessWithoutNullStreams> {
    if (this.child && this.child.exitCode === null) return this.child;
    if (this.childStartAttempt) return this.childStartAttempt;
    const attempt = (async () => {
      const command = await remoteInputCommand(this.platform);
      const child = NodeChildProcess.spawn(command.command, command.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      this.stderrTail = "";

      const lines = NodeReadline.createInterface({ input: child.stdout });
      lines.on("line", (line) => this.handleReplyLine(line));
      child.stderr.on("data", (chunk: Buffer | string) => {
        this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-2_000);
      });
      const rejectPending = () => {
        if (this.child === child) this.child = null;
        const detail = this.stderrTail.trim();
        const error = new Error(
          detail
            ? `The remote-input helper stopped: ${detail}`
            : "The remote-input helper stopped unexpectedly.",
        );
        this.rejectAllPending(error);
      };
      child.once("error", rejectPending);
      child.once("exit", rejectPending);
      return child;
    })();
    this.childStartAttempt = attempt;
    try {
      return await attempt;
    } finally {
      if (this.childStartAttempt === attempt) {
        this.childStartAttempt = null;
      }
    }
  }

  private async sendCommand(
    command:
      | { readonly kind: "input"; readonly input: DesktopRemoteControlInput["input"] }
      | { readonly kind: "reset" }
      | { readonly kind: "cursor" },
  ): Promise<RemoteInputReply> {
    const elevatedPipe = await this.ensureElevatedPipe();
    const id = this.nextCommandId++;
    const payload = JSON.stringify({ id, ...command });

    if (elevatedPipe) {
      return new Promise<RemoteInputReply>((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("The elevated host helper did not acknowledge remote input in time."));
        }, 3_000);
        this.pending.set(id, { resolve, reject, timeout });
        elevatedPipe.writeLine(payload, (cause) => {
          clearTimeout(timeout);
          this.pending.delete(id);
          reject(cause);
        });
      });
    }

    const child = await this.ensureChild();
    return new Promise<RemoteInputReply>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("The host did not acknowledge remote input in time."));
      }, 3_000);
      this.pending.set(id, { resolve, reject, timeout });
      child.stdin.write(`${payload}\n`, (cause) => {
        if (!cause) return;
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(cause);
      });
    });
  }
}

const remoteInputControllers = new Map<NodeJS.Platform, RemoteInputController>();

export function remoteInputControllerForPlatform(platform: NodeJS.Platform): RemoteInputController {
  const existing = remoteInputControllers.get(platform);
  if (existing) return existing;
  const controller = new RemoteInputController(platform);
  remoteInputControllers.set(platform, controller);
  return controller;
}
