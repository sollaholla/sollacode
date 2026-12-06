import * as Effect from "effect/Effect";

import {
  makeProviderCommandReactorBase,
  type ProviderCommandReactorLiveOptions,
} from "./reactorBase.ts";
import { makeSessionLifecycle } from "./sessionLifecycle.ts";
import { makeTurnDispatch } from "./turnDispatch.ts";

export type { ProviderCommandReactorLiveOptions } from "./reactorBase.ts";

export const makeProviderCommandReactorContext = (options?: ProviderCommandReactorLiveOptions) =>
  Effect.gen(function* () {
    const base = yield* makeProviderCommandReactorBase();
    const sessionLifecycle = makeSessionLifecycle(base, options);
    const turnDispatch = makeTurnDispatch(base, sessionLifecycle);

    return {
      ...base,
      ...sessionLifecycle,
      ...turnDispatch,
    };
  });

export type ProviderCommandReactorContext = Effect.Success<
  ReturnType<typeof makeProviderCommandReactorContext>
>;
