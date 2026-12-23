import type { ThreadId } from "@t3tools/contracts";

import type { ActiveSharedRequestRecord } from "./sharedContextState.ts";

/**
 * How a chat's last request ended. `unfinished` was cut short by Solla or the provider,
 * `stopped` by the person, and `finished` got its final reply.
 */
export type SharedWorkEnding = "unfinished" | "stopped" | "finished";

export interface SharedWork {
  readonly ending: SharedWorkEnding;
  readonly record: ActiveSharedRequestRecord;
}

const MAX_CHATS = 256;

/**
 * Each chat's last request, so "continue" can pick up its goal, steering and receipts. Every
 * provider account shares one memory: a chat that moves to another account keeps its work, and
 * an account it left cannot bring back something older.
 */
export class SharedWorkMemory {
  private readonly works = new Map<ThreadId, SharedWork>();

  recall(chatId: ThreadId): SharedWork | undefined {
    return this.works.get(chatId);
  }

  remember(work: SharedWork): void {
    const { chatId } = work.record;
    this.works.delete(chatId);
    this.works.set(chatId, work);
    if (this.works.size > MAX_CHATS) {
      const oldest = this.works.keys().next();
      if (!oldest.done) this.works.delete(oldest.value);
    }
  }

  forget(chatId: ThreadId): void {
    this.works.delete(chatId);
  }
}
