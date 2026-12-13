import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type IsoDateTime,
  ProviderInstanceId,
  ThreadArtifactId,
  ThreadArtifactKey,
  type ThreadArtifactDetail,
  type ThreadArtifactListInput,
  type ThreadArtifactDeleteResult,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import {
  ThreadArtifactService,
  type ThreadArtifactPublishInput,
} from "../../../artifacts/ThreadArtifactService.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { handleThreadArtifact } from "./handlers.ts";
import { ThreadArtifactToolInput, ThreadArtifactToolResult } from "./types.ts";

const decodeInput = Schema.decodeUnknownEffect(ThreadArtifactToolInput);
const decodeResult = Schema.decodeUnknownEffect(ThreadArtifactToolResult);

const callerThreadId = ThreadId.make("thread-artifact-caller");
const otherThreadId = ThreadId.make("thread-artifact-other");
const environmentId = EnvironmentId.make("environment-artifact-test");
const artifactId = ThreadArtifactId.make("artifact-release-notes");
const artifactKey = ThreadArtifactKey.make("release-notes");
const createdAt = "2026-08-21T20:00:00.000Z" as IsoDateTime;

const detail: ThreadArtifactDetail = {
  artifact: {
    artifactId,
    threadId: callerThreadId,
    key: artifactKey,
    title: "Release notes",
    description: null,
    kind: "web",
    currentRevision: 1,
    archivedAt: null,
    createdAt,
    updatedAt: createdAt,
  },
  revision: {
    artifactId,
    revision: 1,
    entryPath: "site/index.html",
    contentType: "text/html",
    byteLength: 31,
    fileCount: 1,
    iconSource: "generated",
    createdAt,
  },
  revisions: [
    {
      artifactId,
      revision: 1,
      entryPath: "site/index.html",
      contentType: "text/html",
      byteLength: 31,
      fileCount: 1,
      iconSource: "generated",
      createdAt,
    },
  ],
  entryResource: {
    _tag: "artifact-revision",
    threadId: callerThreadId,
    artifactId,
    revision: 1,
    path: "site/index.html",
  },
  iconResource: {
    _tag: "artifact-icon",
    threadId: callerThreadId,
    artifactId,
    revision: 1,
  },
};

const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-artifact-handler-test-",
});
const testLayer = Layer.mergeAll(
  configLayer,
  WorkspacePaths.layer,
  ServerSecretStore.layer.pipe(Layer.provide(configLayer)),
).pipe(Layer.provideMerge(NodeServices.layer));

const invocation = (
  capabilities = new Set<McpInvocationContext.McpCapability>(["artifacts"]),
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  threadId: callerThreadId,
  providerSessionId: "provider-session-artifact-test",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities,
  issuedAt: 1,
});

const makeHarness = () => {
  const listInputs: ThreadArtifactListInput[] = [];
  const publishInputs: ThreadArtifactPublishInput[] = [];
  const deleteInputs: ThreadArtifactDeleteResult[] = [];
  const archived: boolean[] = [];
  const reads: ThreadId[] = [];
  const service = ThreadArtifactService.of({
    list: (input) =>
      Effect.sync(() => {
        listInputs.push(input);
        return { threadId: input.threadId, artifacts: [] };
      }),
    get: (input) =>
      Effect.sync(() => {
        reads.push(input.threadId);
        return detail;
      }),
    publish: (input) =>
      Effect.sync(() => {
        publishInputs.push(input);
        return detail;
      }),
    setArchived: (input) =>
      Effect.sync(() => {
        archived.push(input.archived);
        return detail;
      }),
    deleteArtifact: (input) =>
      Effect.sync(() => {
        deleteInputs.push(input);
        return input;
      }),
    createPendingRequest: () => Effect.die("unused"),
    createRevisionRequest: () => Effect.die("unused"),
    cancelPendingRequest: () => Effect.die("unused"),
    subscribe: () => Stream.die("unused"),
    cleanupDeletedThread: () => Effect.die("unused"),
  });
  return { service, listInputs, publishInputs, deleteInputs, archived, reads };
};

/**
 * Thread shells the projection mock serves. Empty by default: the caller is an
 * ordinary thread and artifact operations stay on it. Side-chat tests install
 * a shell claiming a parent.
 */
const projectionsWith = (
  shellsById: ReadonlyMap<string, { isSideChat?: boolean; sideChatParentThreadId?: string }>,
) =>
  Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
    getThreadShellById: (threadId: string) =>
      Effect.succeed(
        shellsById.has(threadId) ? Option.some(shellsById.get(threadId) as never) : Option.none(),
      ),
  });

const runAs = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | ThreadArtifactService
    | McpInvocationContext.McpInvocationContext
    | ProjectionSnapshotQuery.ProjectionSnapshotQuery
  >,
  service: ThreadArtifactService["Service"],
  capabilities?: Set<McpInvocationContext.McpCapability>,
  shellsById: ReadonlyMap<
    string,
    { isSideChat?: boolean; sideChatParentThreadId?: string }
  > = new Map(),
) =>
  effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
    Effect.provideService(ThreadArtifactService, service),
    Effect.provide(projectionsWith(shellsById)),
  );

const seedRevision = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const revisionRoot = path.join(config.artifactsDir, artifactId, "revisions", "1");
  yield* fileSystem.makeDirectory(path.join(revisionRoot, "site"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(revisionRoot, "site", "index.html"),
    "<h1>Release notes</h1>",
  );
  yield* fileSystem.writeFileString(
    path.join(revisionRoot, "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
  );
});

it.layer(testLayer)("thread artifact toolkit", (it) => {
  it.effect(
    "lets a reviewer inspect parent evidence without writing or deleting any revision",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* seedRevision;
        const threadId = ThreadId.make("vibe-review:item:1");
        const call = (input: ThreadArtifactToolInput) =>
          handleThreadArtifact(input).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...invocation(),
              threadId,
            }),
            Effect.provideService(ThreadArtifactService, harness.service),
            Effect.provide(
              projectionsWith(
                new Map([
                  [threadId, { isSideChat: true, sideChatParentThreadId: callerThreadId }],
                  [callerThreadId, {}],
                ]),
              ),
            ),
          );
        yield* call({ action: "list" });
        for (const action of ["delete", "archive", "restore", "publish"] as const) {
          const input = yield* decodeInput({
            action,
            artifactId,
            key: artifactKey,
            title: "Notes",
            kind: "web",
            entryPath: "index.html",
            files: [{ path: "index.html", contentType: "text/html", text: "test" }],
          });
          expect(yield* Effect.flip(call(input))).toMatchObject({
            _tag: "ThreadArtifactInvalidInputError",
            field: "action",
            reason: expect.stringContaining("only list or get"),
          });
        }
        yield* call({ action: "get", artifactId });
        expect(harness.listInputs.map((input) => input.threadId)).toEqual([callerThreadId]);
        expect(harness.reads).toEqual([callerThreadId]);
        expect(harness.publishInputs).toEqual([]);
        expect(harness.deleteInputs).toEqual([]);
        expect(harness.archived).toEqual([]);
      }),
  );

  it.effect("accepts delete through the tool schema and binds it to the credential owner", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const input = yield* decodeInput({
        action: "delete",
        artifactId,
        threadId: otherThreadId,
      });
      const result = yield* runAs(handleThreadArtifact(input), harness.service);
      expect(yield* decodeResult(result)).toMatchObject({
        action: "delete",
        deleted: { threadId: callerThreadId, artifactId },
      });
      expect(harness.deleteInputs).toEqual([{ threadId: callerThreadId, artifactId }]);
      expect(result).not.toHaveProperty("contentUrl");
    }),
  );

  it.effect("rejects deletion without an artifact id or artifacts capability", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const missing = yield* Effect.flip(
        runAs(handleThreadArtifact({ action: "delete" }), harness.service),
      );
      expect(missing).toMatchObject({
        _tag: "ThreadArtifactInvalidInputError",
        field: "artifactId",
      });
      const forbidden = yield* Effect.flip(
        runAs(handleThreadArtifact({ action: "delete", artifactId }), harness.service, new Set()),
      );
      expect(forbidden).toMatchObject({
        _tag: "ThreadArtifactInvalidInputError",
        field: "capability",
      });
      expect(harness.deleteInputs).toEqual([]);
    }),
  );

  it.effect(
    "uses the connected parent for deletion and the caller after promotion or parent removal",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        const shells = new Map([
          [callerThreadId as string, { isSideChat: true, sideChatParentThreadId: otherThreadId }],
          [otherThreadId as string, {}],
        ]);
        yield* runAs(
          handleThreadArtifact({ action: "delete", artifactId }),
          harness.service,
          undefined,
          shells,
        );
        shells.delete(otherThreadId);
        yield* runAs(
          handleThreadArtifact({ action: "delete", artifactId }),
          harness.service,
          undefined,
          shells,
        );
        shells.set(callerThreadId, { isSideChat: false, sideChatParentThreadId: otherThreadId });
        shells.set(otherThreadId, {});
        yield* runAs(
          handleThreadArtifact({ action: "delete", artifactId }),
          harness.service,
          undefined,
          shells,
        );
        expect(harness.deleteInputs.map((input) => input.threadId)).toEqual([
          otherThreadId,
          callerThreadId,
          callerThreadId,
        ]);
      }),
  );

  it.effect("rejects credentials without the artifacts capability before service access", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const error = yield* Effect.flip(
        runAs(handleThreadArtifact({ action: "list" }), harness.service, new Set()),
      );

      expect(error._tag).toBe("ThreadArtifactInvalidInputError");
      if (error._tag !== "ThreadArtifactInvalidInputError") {
        return yield* Effect.die(`Unexpected artifact error: ${error._tag}`);
      }
      expect(error.field).toBe("capability");
      expect(harness.listInputs).toEqual([]);
    }),
  );

  it.effect("binds list access to the credential thread even when input carries another id", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const input = {
        action: "list",
        includeArchived: true,
        threadId: otherThreadId,
      } as ThreadArtifactToolInput;

      const result = yield* runAs(handleThreadArtifact(input), harness.service);

      if (result.action !== "list") {
        return yield* Effect.die(`Unexpected artifact action: ${result.action}`);
      }
      expect(result.list?.threadId).toBe(callerThreadId);
      expect(harness.listInputs).toEqual([{ threadId: callerThreadId, includeArchived: true }]);
    }),
  );

  it.effect("publishes for the credential thread and returns remote-safe artifact addresses", () =>
    Effect.gen(function* () {
      yield* seedRevision;
      const harness = makeHarness();
      const result = yield* runAs(
        handleThreadArtifact({
          action: "publish",
          key: artifactKey,
          title: "Release notes",
          kind: "web",
          entryPath: "site/index.html",
          files: [
            {
              path: "site/index.html",
              contentType: "text/html",
              text: "<h1>Release notes</h1>",
            },
          ],
        }),
        harness.service,
      );

      if (result.action !== "publish") {
        return yield* Effect.die(`Unexpected artifact action: ${result.action}`);
      }
      expect(harness.publishInputs).toHaveLength(1);
      expect(harness.publishInputs[0]?.threadId).toBe(callerThreadId);
      expect(harness.publishInputs[0]?.key).toBe(artifactKey);
      expect(new TextDecoder().decode(harness.publishInputs[0]?.files[0]?.bytes)).toBe(
        "<h1>Release notes</h1>",
      );
      expect(result.contentUrl).toMatch(
        /^\/api\/assets\/[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+\/site\/index[.]html$/u,
      );
      expect(result.iconUrl).toMatch(
        /^\/api\/assets\/[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+\/icon[.]svg$/u,
      );
      expect(result.contentUrl).not.toContain("localhost");
      expect(result.openPath).toBe(
        "/environment-artifact-test/thread-artifact-caller?artifact=artifact-release-notes",
      );
      expect(result.deepLink).toBe(result.openPath);
      expect(result.resourceUri).toBe(
        "t3-artifact://environment-artifact-test/thread-artifact-caller/artifact-release-notes/revisions/1/site/index.html",
      );
      expect(result.expiresAt).toBeGreaterThan(0);
    }),
  );

  it.effect("a connected side chat manages its parent thread's artifacts", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const shells = new Map([
        [callerThreadId as string, { isSideChat: true, sideChatParentThreadId: otherThreadId }],
        [otherThreadId as string, {}],
      ]);
      yield* runAs(handleThreadArtifact({ action: "list" }), harness.service, undefined, shells);
      expect(harness.listInputs.map((input) => input.threadId)).toEqual([otherThreadId]);

      const result = yield* runAs(
        handleThreadArtifact({
          action: "publish",
          key: artifactKey,
          title: "Release notes",
          kind: "web",
          entryPath: "site/index.html",
          files: [
            { path: "site/index.html", contentType: "text/html", text: "<html>hello</html>" },
          ],
        }),
        harness.service,
        undefined,
        shells,
      );
      expect(harness.publishInputs.map((input) => input.threadId)).toEqual([otherThreadId]);
      if (result.action !== "publish") {
        return yield* Effect.die(`Unexpected artifact action: ${result.action}`);
      }
      // Addresses point at the artifact's owner thread, not the side chat.
      expect(result.openPath).toBe(
        "/environment-artifact-test/thread-artifact-other?artifact=artifact-release-notes",
      );
    }),
  );

  it.effect("a side chat whose parent is gone falls back to its own artifacts", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      // The shell claims a parent, but no parent shell exists any more.
      const shells = new Map([
        [callerThreadId as string, { isSideChat: true, sideChatParentThreadId: otherThreadId }],
      ]);
      yield* runAs(handleThreadArtifact({ action: "list" }), harness.service, undefined, shells);
      expect(harness.listInputs.map((input) => input.threadId)).toEqual([callerThreadId]);
    }),
  );

  it.effect(
    "publishes localPath files from authorized roots and rejects sensitive host paths",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;

        const okDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "artifact-ok-" });
        yield* fileSystem.writeFileString(path.join(okDir, "index.html"), "<h1>Safe</h1>");

        const secretsDir = path.join(config.stateDir, "secrets");
        yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
        const secretPath = path.join(secretsDir, "credentials.json");
        yield* fileSystem.writeFileString(secretPath, '{"secret":"top"}');

        const harness = makeHarness();
        const okResult = yield* runAs(
          handleThreadArtifact({
            action: "publish",
            key: artifactKey,
            title: "Safe artifact",
            kind: "web",
            entryPath: "index.html",
            localDir: okDir,
            files: [
              {
                path: "index.html",
                contentType: "text/html",
                localPath: "index.html",
              },
            ],
          }),
          harness.service,
        );
        expect(okResult.action).toBe("publish");

        const sensitiveError = yield* Effect.flip(
          runAs(
            handleThreadArtifact({
              action: "publish",
              key: artifactKey,
              title: "Leak attempt",
              kind: "web",
              entryPath: "credentials.json",
              localDir: secretsDir,
              files: [
                {
                  path: "credentials.json",
                  contentType: "application/json",
                  localPath: "credentials.json",
                },
              ],
            }),
            harness.service,
          ),
        );
        expect(sensitiveError._tag).toBe("ThreadArtifactInvalidInputError");
        if (sensitiveError._tag === "ThreadArtifactInvalidInputError") {
          expect(sensitiveError.reason).toMatch(/sensitive system or credential files/);
        }

        const gitDir = path.join(okDir, ".git");
        yield* fileSystem.makeDirectory(gitDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(gitDir, "config"), "[core]\n");
        yield* fileSystem.symlink(path.join(gitDir, "config"), path.join(okDir, "git-link.txt"));

        for (const [localDir, localPath] of [
          [okDir, ".git/config"],
          [okDir, "git-link.txt"],
          [gitDir, "config"],
        ] as const) {
          const gitError = yield* Effect.flip(
            runAs(
              handleThreadArtifact({
                action: "publish",
                key: artifactKey,
                title: "Git leak attempt",
                kind: "web",
                entryPath: "config.txt",
                localDir,
                files: [
                  {
                    path: "config.txt",
                    contentType: "text/plain",
                    localPath,
                  },
                ],
              }),
              harness.service,
            ),
          );
          expect(gitError._tag).toBe("ThreadArtifactInvalidInputError");
          if (gitError._tag === "ThreadArtifactInvalidInputError") {
            expect(gitError.reason).toMatch(/repository metadata/);
          }
        }
      }),
  );
});
