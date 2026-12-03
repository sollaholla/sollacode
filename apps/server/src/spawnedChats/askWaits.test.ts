import { assert, describe, it } from "vite-plus/test";

import {
  beginAskWait,
  endAskWait,
  isAskWaiting,
  noteAskAnswered,
  wasAnsweredByAsk,
  type AskWaits,
} from "./askWaits.ts";
import { makeSpawnedChatIndex } from "./SpawnedChatWatches.ts";

const world = () => {
  const index = makeSpawnedChatIndex();
  index.byChild.set("child", {
    childThreadId: "child",
    spawnerThreadId: "starter",
    createdAt: "2026-01-02T09:00:00.000Z",
    lastNoticeKey: null,
    waitingEpisodes: 0,
  });
  index.bySpawner.set("starter", new Set(["child"]));
  const waits: AskWaits = { live: new Map(), answered: new Map() };
  return { index, waits };
};

describe("ask waits", () => {
  it("counts overlapping waits by the chat that started the target", () => {
    const { index, waits } = world();
    beginAskWait("child", "starter", waits, index);
    beginAskWait("child", "starter", waits, index);
    assert.isTrue(isAskWaiting("child", "starter", waits));
    endAskWait("child", "starter", waits);
    assert.isTrue(isAskWaiting("child", "starter", waits));
    endAskWait("child", "starter", waits);
    assert.isFalse(isAskWaiting("child", "starter", waits));
    // Nothing is left behind once the last wait ends.
    assert.strictEqual(waits.live.size, 0);
    endAskWait("child", "starter", waits);
    assert.strictEqual(waits.live.size, 0);
  });

  it("records nothing for chats that are not watched by the asker", () => {
    const { index, waits } = world();
    beginAskWait("child", "someone-else", waits, index);
    beginAskWait("unwatched", "starter", waits, index);
    noteAskAnswered("child", "someone-else", "turn-1", waits, index);
    noteAskAnswered("unwatched", "starter", "turn-1", waits, index);
    assert.strictEqual(waits.live.size, 0);
    assert.strictEqual(waits.answered.size, 0);
  });

  it("remembers only the turn an ask last carried back", () => {
    const { index, waits } = world();
    noteAskAnswered("child", "starter", "turn-1", waits, index);
    assert.isTrue(wasAnsweredByAsk("child", "starter", "turn-1", waits));
    assert.isFalse(wasAnsweredByAsk("child", "starter", "turn-2", waits));
    assert.isFalse(wasAnsweredByAsk("child", "someone-else", "turn-1", waits));
    noteAskAnswered("child", "starter", "turn-2", waits, index);
    assert.isFalse(wasAnsweredByAsk("child", "starter", "turn-1", waits));
    assert.strictEqual(waits.answered.size, 1);
  });
});
