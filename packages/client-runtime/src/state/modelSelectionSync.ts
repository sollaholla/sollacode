import type { EnvironmentId, ModelSelection, ProviderInstanceId } from "@t3tools/contracts";

import {
  areModelSelectionsEqual,
  coerceSelectionForChatMode,
  type SharedBackendModelContext,
} from "./modelSelection.ts";
import { isSharedBackendChatMode } from "./sharedBackendSelectors.ts";

interface PendingSelectionEntry {
  readonly raw: ModelSelection;
  readonly effective: ModelSelection;
}

/** Keep an earlier server echo from replacing a newer local picker choice. */
export class PendingModelSelections {
  private readonly pending = new Map<string, PendingSelectionEntry>();

  set(
    threadKey: string,
    selection: ModelSelection,
    sharedBackendContext?: SharedBackendModelContext | null,
  ): void {
    const effective =
      sharedBackendContext && isSharedBackendChatMode(sharedBackendContext.settings)
        ? coerceSelectionForChatMode(selection, sharedBackendContext)
        : selection;
    this.pending.set(threadKey, { raw: selection, effective });
  }

  accept(
    threadKey: string,
    selection: ModelSelection,
    sharedBackendContext?: SharedBackendModelContext | null,
  ): boolean {
    const entry = this.pending.get(threadKey);
    if (!entry) {
      return true;
    }
    if (sharedBackendContext && isSharedBackendChatMode(sharedBackendContext.settings)) {
      const expected = coerceSelectionForChatMode(entry.effective, sharedBackendContext);
      const echoed = coerceSelectionForChatMode(selection, sharedBackendContext);
      if (!areModelSelectionsEqual(expected, echoed)) {
        return false;
      }
      this.pending.delete(threadKey);
      return true;
    }
    if (JSON.stringify(entry.effective) !== JSON.stringify(selection)) return false;
    this.pending.delete(threadKey);
    return true;
  }

  failed(threadKey: string, selection: ModelSelection): void {
    const entry = this.pending.get(threadKey);
    if (entry && (entry.raw === selection || entry.effective === selection)) {
      this.pending.delete(threadKey);
    }
  }

  /**
   * Clears pending thread selections targeting a provider instance (optionally
   * scoped to one `environmentId`) when that instance's Shared Backend model
   * changes so chats immediately adopt the updated shared model from the server.
   */
  clearForInstance(instanceId: ProviderInstanceId, environmentId?: EnvironmentId): void {
    const prefixColon = environmentId === undefined ? null : `${environmentId}:`;
    const prefixSlash = environmentId === undefined ? null : `${environmentId}/`;
    for (const [threadKey, entry] of this.pending.entries()) {
      if (entry.effective.instanceId !== instanceId && entry.raw.instanceId !== instanceId) {
        continue;
      }
      if (
        prefixColon !== null &&
        prefixSlash !== null &&
        !threadKey.startsWith(prefixColon) &&
        !threadKey.startsWith(prefixSlash)
      ) {
        continue;
      }
      this.pending.delete(threadKey);
    }
  }
}
