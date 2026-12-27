import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { VibeBoards } from "../VibeBoards.ts";
import type { BuilderMessage } from "../waits.ts";

/** For tests: a board whose one ticket waits, and that keeps every message for its Builder in `kept`. */
export const waitingBoard = (kept: Array<BuilderMessage>) =>
  Layer.mock(VibeBoards)({
    store: {} as never,
    git: {} as never,
    relayToBuilder: (message) =>
      Effect.sync(() => {
        kept.push(message);
        return { held: true as const, itemTitle: "Publish the report" };
      }),
  });
