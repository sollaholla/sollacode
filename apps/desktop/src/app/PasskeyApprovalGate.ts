// @effect-diagnostics nodeBuiltinImport:off - Uses node:crypto for request ids and holds an in-memory promise gate for interactive passkey approval.
// @effect-diagnostics globalTimers:off - Bounded timeout so a webview passkey ceremony never hangs forever if the renderer closes.
import * as NodeCrypto from "node:crypto";

import type { DesktopPasskeyVerificationRequest } from "@t3tools/contracts";

const PASSKEY_APPROVAL_TIMEOUT_MS = 120_000;

interface PendingPasskeyApproval {
  readonly resolve: (approved: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Coordinates interactive passkey verification between Electron's preview
 * session (`select-webauthn-account` / WebAuthn ceremonies) and the renderer's
 * HostElevationCoordinator, which forwards the prompt to the server's
 * HostApprovalBroker so any connected device (desktop, web, or a phone) can answer.
 */
export class PasskeyApprovalGate {
  private required = false;
  private readonly pending = new Map<string, PendingPasskeyApproval>();
  private readonly listeners = new Set<(request: DesktopPasskeyVerificationRequest) => void>();

  isRequired(): boolean {
    return this.required;
  }

  setRequired(required: boolean): void {
    this.required = required;
    if (!required) {
      for (const [requestId, entry] of this.pending) {
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        entry.resolve(true);
      }
    }
  }

  subscribe(listener: (request: DesktopPasskeyVerificationRequest) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  requestApproval(input: {
    readonly rpId: string;
    readonly operation: "get" | "create";
    readonly accountName?: string;
    readonly origin?: string;
  }): Promise<boolean> {
    if (!this.required) return Promise.resolve(true);
    if (this.listeners.size === 0) return Promise.resolve(false);

    const requestId = `passkey-${NodeCrypto.randomUUID()}`;
    const request: DesktopPasskeyVerificationRequest = {
      requestId,
      rpId: input.rpId,
      operation: input.operation,
      ...(input.accountName ? { accountName: input.accountName } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
    };

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(requestId)) return;
        resolve(false);
      }, PASSKEY_APPROVAL_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, timer });
      for (const listener of this.listeners) {
        try {
          listener(request);
        } catch {
          // Ignore individual listener failures.
        }
      }
    });
  }

  resolveApproval(requestId: string, approved: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    entry.resolve(approved);
  }
}

export const desktopPasskeyApprovalGate = new PasskeyApprovalGate();
