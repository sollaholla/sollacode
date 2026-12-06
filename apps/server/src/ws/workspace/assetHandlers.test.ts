import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadArtifactId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import { ThreadArtifactService } from "../../artifacts/ThreadArtifactService.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import type { WsRpcSessionContext } from "../shared.ts";
import { makeAssetWorkspaceHandlers } from "./assetHandlers.ts";

class TestArtifactNotFoundError extends Data.TaggedError("TestArtifactNotFoundError")<{
  readonly threadId: ThreadId;
}> {}

describe("makeAssetWorkspaceHandlers side-chat artifact resolution", () => {
  it.effect(
    "resolves historical artifact revisions and icons against the owning parent thread for connected side chats",
    () => {
      const parentThreadId = ThreadId.make("thread-parent");
      const sideChatThreadId = ThreadId.make("thread-side-chat");
      const artifactId = ThreadArtifactId.make("artifact-widget");
      const getArtifact = vi.fn(({ threadId }: { readonly threadId: ThreadId }) =>
        threadId === parentThreadId
          ? Effect.succeed({
              artifact: { id: artifactId, threadId: parentThreadId },
              revisions: [{ revision: 1, entryPath: "index.html" }],
            })
          : Effect.fail(new TestArtifactNotFoundError({ threadId })),
      );

      const testLayer = Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-asset-sidechat-test-" }),
        WorkspacePaths.layer,
        Layer.succeed(ServerSecretStore.ServerSecretStore, {
          getOrCreateRandom: (_name: string, bytes: number) =>
            Effect.succeed(new Uint8Array(bytes).fill(7)),
        } as never),
        Layer.succeed(ProjectionSnapshotQuery.ProjectionSnapshotQuery, {
          getThreadShellById: (threadId: ThreadId) =>
            Effect.succeed(
              threadId === sideChatThreadId
                ? Option.some({
                    id: threadId,
                    isSideChat: true,
                    sideChatParentThreadId: parentThreadId,
                  })
                : threadId === parentThreadId
                  ? Option.some({
                      id: threadId,
                      isSideChat: false,
                      sideChatParentThreadId: null,
                    })
                  : Option.none(),
            ),
        } as never),
        Layer.succeed(ThreadArtifactService, {
          get: getArtifact,
        } as never),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const observeRpcEffect: WsRpcSessionContext["observeRpcEffect"] = (_method, effect) => effect;

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig;
        const revisionDir = path.join(config.artifactsDir, artifactId, "revisions", "1");
        yield* fs.makeDirectory(revisionDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(revisionDir, "index.html"),
          "<html><body>ok</body></html>",
        );
        yield* fs.writeFileString(
          path.join(revisionDir, "icon.svg"),
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>',
        );

        const handlers = yield* makeAssetWorkspaceHandlers(
          { observeRpcEffect } as never,
          {
            verifyAuthorizedWorkspaceCwd: () =>
              Effect.succeed({ authorized: false, canonicalCwd: "" }),
          } as never,
        );

        const callCreateUrl = handlers[WS_METHODS.assetsCreateUrl] as (input: {
          readonly resource:
            | {
                readonly _tag: "artifact-revision";
                readonly threadId: ThreadId;
                readonly artifactId: ThreadArtifactId;
                readonly revision: number;
                readonly path: string;
              }
            | {
                readonly _tag: "artifact-icon";
                readonly threadId: ThreadId;
                readonly artifactId: ThreadArtifactId;
                readonly revision: number;
              };
        }) => Effect.Effect<{ readonly relativeUrl: string; readonly expiresAt: number }, never>;

        const revisionResult = yield* callCreateUrl({
          resource: {
            _tag: "artifact-revision",
            threadId: sideChatThreadId,
            artifactId,
            revision: 1,
            path: "index.html",
          },
        });
        const iconResult = yield* callCreateUrl({
          resource: {
            _tag: "artifact-icon",
            threadId: sideChatThreadId,
            artifactId,
            revision: 1,
          },
        });

        expect(revisionResult.relativeUrl).toContain("/api/assets/");
        expect(iconResult.relativeUrl).toContain("/api/assets/");
        expect(getArtifact).toHaveBeenCalledTimes(2);
        expect(getArtifact).toHaveBeenNthCalledWith(1, {
          threadId: parentThreadId,
          artifactId,
        });
        expect(getArtifact).toHaveBeenNthCalledWith(2, {
          threadId: parentThreadId,
          artifactId,
        });
      }).pipe(Effect.provide(testLayer));
    },
  );
});
