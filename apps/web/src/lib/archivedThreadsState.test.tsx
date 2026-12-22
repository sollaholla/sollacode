// @vitest-environment happy-dom
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { cachedQueryAtom } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type OrchestrationShellSnapshot,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useArchivedThreadLookup } from "./archivedThreadsState";

const server = vi.hoisted(() => ({
  archivedIds: [] as ReadonlyArray<string>,
  requests: 0,
  atom: null as unknown,
}));

vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: { archivedShellSnapshot: () => server.atom },
}));
vi.mock("../state/shell", () => {
  const none = Atom.make(() => AsyncResult.success([]));
  const noSnapshot = Atom.make(() => null);
  return {
    environmentShell: { deferredAtom: () => none },
    environmentSnapshotAtom: () => noSnapshot,
  };
});

const environmentId = EnvironmentId.make("env-1");
const chat = (id: string) => scopeThreadRef(environmentId, ThreadId.make(id));

type Lookup = ReturnType<typeof useArchivedThreadLookup>;
let seen: Array<Lookup> = [];
let root: Root;
let releaseList: () => void;

function Probe({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  seen.push(useArchivedThreadLookup(threadRef, true));
  return null;
}
const open = (threadRef: ScopedThreadRef) =>
  act(async () => {
    root.render(
      <AppAtomRegistryProvider>
        <Probe threadRef={threadRef} />
      </AppAtomRegistryProvider>,
    );
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  seen = [];
  server.archivedIds = ["old-chat"];
  server.requests = 0;
  const query = cachedQueryAtom(
    Atom.runtime(Layer.empty).atom(
      Effect.suspend(() => {
        server.requests += 1;
        const threads = server.archivedIds.map((id) => ({ id }));
        return Effect.as(Effect.yieldNow, { threads } as unknown as OrchestrationShellSnapshot);
      }),
    ),
    {},
  );
  server.atom = query;
  // The desktop app keeps this list loaded for as long as it runs.
  releaseList = appAtomRegistry.mount(query);
  await vi.waitFor(() =>
    expect(AsyncResult.isSuccess(appAtomRegistry.get(query)) && server.requests).toBe(1),
  );
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  releaseList();
  vi.unstubAllGlobals();
});

it("finds a chat archived after the list loaded, without ever reporting it missing", async () => {
  server.archivedIds = ["old-chat", "auto-route-chat"];
  await open(chat("auto-route-chat"));
  await vi.waitFor(() => expect(seen.at(-1)?.thread?.id).toBe("auto-route-chat"));
  expect(seen.some((lookup) => lookup.thread === null && !lookup.pending)).toBe(false);
  expect(server.requests).toBe(2);
});

it("gives up after one refresh when the chat is really gone, and rechecks for the next chat", async () => {
  await open(chat("deleted-chat"));
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ thread: null, pending: false }));
  await open(chat("deleted-chat"));
  expect(server.requests).toBe(2);

  await open(chat("another-chat"));
  await vi.waitFor(() => expect(server.requests).toBe(3));
});

it("does not refresh for a chat already in the list", async () => {
  await open(chat("old-chat"));
  expect(seen.at(-1)?.thread?.id).toBe("old-chat");
  expect(server.requests).toBe(1);
});
