// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Runs inside pxpipe's own fetch call, outside the Effect runtime.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeNet from "node:net";

import { isLoopbackHost } from "../../startupAccess.ts";
import { connectDelayMs, makeUplinkGuard, type UplinkGuard } from "./uplinkGuard.ts";

/** Small enough that a slowdown or an abort takes effect within a moment. */
const UPLOAD_CHUNK_BYTES = 64 * 1024;

export interface UploadTurn {
  /** Called once the whole body is on its way, well before Claude answers. */
  readonly onSent: () => void;
}

const currentTurn = new NodeAsyncHooks.AsyncLocalStorage<UploadTurn>();

/** Runs a proxy call whose upload should go out in pieces and report when it is sent. */
export const withUploadTurn = <A>(turn: UploadTurn, run: () => A): A => currentTurn.run(turn, run);

// One guard per service: every chat shares the connection it protects.
const guards = new Map<string, UplinkGuard>();
function guardFor(url: URL): UplinkGuard | null {
  // An upload to this computer never touches the internet connection.
  if (isLoopbackHost(url.hostname)) return null;
  let guard = guards.get(url.host);
  if (!guard) {
    const port = Number(url.port) || (url.protocol === "http:" ? 80 : 443);
    const host = NodeNet.isIPv6(url.hostname.slice(1, -1))
      ? url.hostname.slice(1, -1)
      : url.hostname;
    guard = makeUplinkGuard({ probe: () => connectDelayMs(host, port) });
    guards.set(url.host, guard);
  }
  return guard;
}

/**
 * A body that is read in pieces. It is a `Blob` rather than a bare stream
 * because `fetch` turns a sign-in error (401) into a connection failure when the
 * body could not be read a second time.
 */
class BodyInPieces extends Blob {
  readonly #body: Uint8Array;
  readonly #guard: UplinkGuard | null;
  readonly #finish: () => void;

  constructor(body: Uint8Array, guard: UplinkGuard | null, finish: () => void) {
    super();
    this.#body = body;
    this.#guard = guard;
    this.#finish = finish;
  }

  override get size(): number {
    return this.#body.byteLength;
  }

  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    const body = this.#body;
    const guard = this.#guard;
    const finish = this.#finish;
    let offset = 0;
    return new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        async pull(controller) {
          // Asked for more after the last piece: that piece has been handed over.
          if (offset >= body.byteLength) {
            finish();
            controller.close();
            return;
          }
          const piece = body.slice(offset, offset + UPLOAD_CHUNK_BYTES);
          offset += piece.byteLength;
          await guard?.waitForRoom(piece.byteLength);
          controller.enqueue(piece);
        },
        cancel: finish,
      },
      { highWaterMark: 0 },
    );
  }
}

/**
 * `fetch` for Claude uploads. Handing the whole body over at once hides when
 * it has been sent, so a slot stayed taken until Claude answered. The size is
 * still announced, so the service sees the same request as before.
 */
export const fetchInTurn = (input: string, init: RequestInit): Promise<Response> => {
  const turn = currentTurn.getStore();
  const { body } = init;
  if (!turn || !(body instanceof Uint8Array)) return fetch(input, init);
  const url = new URL(input);
  const guard = guardFor(url);
  const endGuard = guard?.begin();
  const finish = () => {
    endGuard?.();
    turn.onSent();
  };
  // Also ends it when the connection fails before the body is read.
  return fetch(input, { ...init, body: new BodyInPieces(body, guard, finish) }).finally(finish);
};
