import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ThreadArtifactId,
  ThreadArtifactKey,
  ThreadId,
  type ThreadArtifactStreamItem,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import Migration054 from "../persistence/Migrations/054_ThreadArtifacts.ts";
import Migration095 from "../persistence/Migrations/095_ThreadArtifactRequests.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { decodeArtifactManifest } from "./ArtifactManifest.ts";
import {
  sanitizeArtifactIconSvg,
  ThreadArtifactService,
  THREAD_ARTIFACT_MAX_REVISIONS,
  THREAD_ARTIFACT_THREAD_MAX_BYTES,
  DEFAULT_ARTIFACT_ICON_SVG,
  layer as ThreadArtifactServiceLive,
  makeThreadArtifactService,
} from "./ThreadArtifactService.ts";

const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-thread-artifact-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));
const infrastructure = Layer.mergeAll(
  NodeSqliteClient.layerMemory(),
  configLayer,
  NodeServices.layer,
);
const testSchema = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`
      CREATE TABLE projection_threads (
        thread_id TEXT PRIMARY KEY,
        deleted_at TEXT
      )
    `;
    yield* Migration054;
    yield* Migration095;
  }),
).pipe(Layer.provideMerge(infrastructure));
const testLayer = ThreadArtifactServiceLive.pipe(Layer.provideMerge(testSchema));

const encoder = new TextEncoder();
const key = (value: string) => ThreadArtifactKey.make(value);

const insertThread = (threadId: ReturnType<typeof ThreadId.make>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_threads (thread_id, deleted_at)
      VALUES (${threadId}, NULL)
    `;
  });

describe("sanitizeArtifactIconSvg", () => {
  it("keeps the safe icon subset and strips unsafe attributes", () => {
    expect(
      sanitizeArtifactIconSvg(
        '<svg viewBox="0 0 24 24" onclick="alert(1)"><path d="M1 1h2" fill="#fff" /></svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1h2" fill="#fff"></path></svg>',
    );
  });

  it("rejects executable elements, doctypes, and excessive node counts", () => {
    expect(sanitizeArtifactIconSvg("<svg><script>alert(1)</script></svg>")).toBeNull();
    expect(sanitizeArtifactIconSvg('<!DOCTYPE svg><svg viewBox="0 0 1 1"></svg>')).toBeNull();
    expect(
      sanitizeArtifactIconSvg(`<svg>${"<g>".repeat(65)}${"</g>".repeat(65)}</svg>`),
    ).toBeNull();
  });
});

const layer = it.layer(testLayer);

layer("ThreadArtifactService", (it) => {
  it.effect("revises by stable thread-local key and supports reversible archive", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-artifact-stable-key");
      yield* insertThread(threadId);

      const first = yield* service.publish({
        threadId,
        key: key("release-notes"),
        title: "Release notes",
        description: "Remote-ready notes",
        kind: "web",
        entryPath: "site/index.html",
        files: [
          {
            path: "site/index.html",
            contentType: "text/html",
            bytes: encoder.encode(
              '<link rel="stylesheet" href="styles/app.css"><script src="scripts/app.js"></script>',
            ),
          },
          {
            path: "site/styles/app.css",
            contentType: "text/css",
            bytes: encoder.encode("body { color: rebeccapurple; }"),
          },
          {
            path: "site/scripts/app.js",
            contentType: "text/javascript",
            bytes: encoder.encode("document.body.dataset.ready = 'true';"),
          },
        ],
        iconSvg: "<svg><script>alert(1)</script></svg>",
      });

      assert.strictEqual(first.artifact.key, "release-notes");
      assert.strictEqual(first.artifact.currentRevision, 1);
      assert.strictEqual(first.revision?.iconSource, "generated");
      const firstIconPath = path.join(
        config.artifactsDir,
        first.artifact.artifactId,
        "revisions",
        "1",
        "icon.svg",
      );
      const firstIcon = yield* fileSystem.readFileString(firstIconPath);
      expect(firstIcon).toBe(DEFAULT_ARTIFACT_ICON_SVG);
      expect(firstIcon).not.toContain("script");

      const second = yield* service.publish({
        threadId,
        key: key("release-notes"),
        title: "Release notes v2",
        kind: "web",
        entryPath: "site/index.html",
        files: [
          {
            path: "site/index.html",
            contentType: "text/html",
            bytes: encoder.encode("<main>revision two</main>"),
          },
        ],
        iconSvg:
          '<svg viewBox="0 0 24 24" onclick="bad()"><circle cx="12" cy="12" r="8" fill="#123456" /></svg>',
      });

      assert.strictEqual(second.artifact.artifactId, first.artifact.artifactId);
      assert.strictEqual(second.artifact.currentRevision, 2);
      assert.deepStrictEqual(
        second.revisions.map((revision) => revision.revision),
        [2, 1],
      );
      assert.strictEqual(second.revision?.iconSource, "provided");
      const secondIcon = yield* fileSystem.readFileString(
        path.join(config.artifactsDir, second.artifact.artifactId, "revisions", "2", "icon.svg"),
      );
      expect(secondIcon).not.toContain("onclick");
      expect(secondIcon).toContain("#123456");

      const manifest = yield* fileSystem.readFileString(
        path.join(
          config.artifactsDir,
          second.artifact.artifactId,
          "revisions",
          "2",
          ".manifest.json",
        ),
      );
      expect(Option.getOrThrow(decodeArtifactManifest(manifest))).toMatchObject({
        version: 1,
        entryPath: "site/index.html",
        files: [{ path: "site/index.html", contentType: "text/html" }],
      });

      const archived = yield* service.setArchived({
        threadId,
        artifactId: first.artifact.artifactId,
        archived: true,
      });
      assert.isNotNull(archived.artifact.archivedAt);
      assert.lengthOf((yield* service.list({ threadId })).artifacts, 0);
      assert.lengthOf((yield* service.list({ threadId, includeArchived: true })).artifacts, 1);

      const restored = yield* service.setArchived({
        threadId,
        artifactId: first.artifact.artifactId,
        archived: false,
      });
      assert.isNull(restored.artifact.archivedAt);
      assert.lengthOf((yield* service.list({ threadId })).artifacts, 1);
    }),
  );

  it.effect(
    "deletes one artifact irreversibly — rows and bytes — without touching its neighbours",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadArtifactService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const threadId = ThreadId.make("thread-artifact-delete");
        yield* insertThread(threadId);

        const publish = (artifactKey: string, body: string) =>
          service.publish({
            threadId,
            key: key(artifactKey),
            title: `Artifact ${artifactKey}`,
            kind: "markdown",
            entryPath: "notes.md",
            files: [
              { path: "notes.md", contentType: "text/markdown", bytes: encoder.encode(body) },
            ],
          });
        const doomed = yield* publish("doomed", "first revision");
        yield* publish("doomed", "second revision");
        const survivor = yield* publish("survivor", "still here");

        const doomedDirectory = path.join(config.artifactsDir, doomed.artifact.artifactId);
        assert.isTrue(yield* fileSystem.exists(doomedDirectory));

        const otherThreadId = ThreadId.make("thread-artifact-delete-other");
        yield* insertThread(otherThreadId);
        const forbidden = yield* service
          .deleteArtifact({ threadId: otherThreadId, artifactId: doomed.artifact.artifactId })
          .pipe(Effect.flip);
        assert.strictEqual(forbidden._tag, "ThreadArtifactNotFoundError");
        assert.isTrue(yield* fileSystem.exists(doomedDirectory));

        // Seed quota accounting without writing a 200 MiB test fixture. Archive
        // must still count these revisions; permanent deletion must free them.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE thread_artifact_revisions SET byte_length = ${THREAD_ARTIFACT_THREAD_MAX_BYTES}
          WHERE artifact_id = ${doomed.artifact.artifactId} AND revision = 1`;
        yield* service.setArchived({
          threadId,
          artifactId: doomed.artifact.artifactId,
          archived: true,
        });
        const full = yield* publish("replacement", "new content").pipe(Effect.flip);
        assert.strictEqual(full._tag, "ThreadArtifactQuotaExceededError");

        const deleted = yield* service.deleteArtifact({
          threadId,
          artifactId: doomed.artifact.artifactId,
        });
        assert.strictEqual(deleted.artifactId, doomed.artifact.artifactId);
        assert.isFalse(yield* fileSystem.exists(doomedDirectory));

        // Gone from every view — including the archived one — and a second
        // delete reports not-found instead of pretending it worked.
        const remaining = yield* service.list({ threadId, includeArchived: true });
        assert.deepStrictEqual(
          remaining.artifacts.map((entry) => entry.artifact.artifactId),
          [survivor.artifact.artifactId],
        );
        const refetch = yield* service
          .get({ threadId, artifactId: doomed.artifact.artifactId })
          .pipe(Effect.flip);
        assert.strictEqual(refetch._tag, "ThreadArtifactNotFoundError");
        const again = yield* service
          .deleteArtifact({ threadId, artifactId: doomed.artifact.artifactId })
          .pipe(Effect.flip);
        assert.strictEqual(again._tag, "ThreadArtifactNotFoundError");

        const survivorBytes = yield* fileSystem.readFileString(
          path.join(
            config.artifactsDir,
            survivor.artifact.artifactId,
            "revisions",
            "1",
            "notes.md",
          ),
        );
        assert.strictEqual(survivorBytes, "still here");
        const replacement = yield* publish("replacement", "new content");
        assert.strictEqual(replacement.revision?.revision, 1);
      }),
  );

  it.effect("keeps the newest revisions of a republished artifact under one id", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-artifact-rolling-window");
      yield* insertThread(threadId);

      const publish = (body: string) =>
        service.publish({
          threadId,
          key: key("weekly"),
          title: "Weekly",
          kind: "markdown",
          entryPath: "notes.md",
          files: [{ path: "notes.md", contentType: "text/markdown", bytes: encoder.encode(body) }],
        });
      const first = yield* publish("revision 1");
      const artifactId = first.artifact.artifactId;
      const revisionDirectory = (revision: number) =>
        path.join(config.artifactsDir, artifactId, "revisions", String(revision));

      const total = THREAD_ARTIFACT_MAX_REVISIONS + 2;
      let last = first;
      for (let revision = 2; revision <= total; revision += 1) {
        last = yield* publish(`revision ${revision}`);
      }

      // Same artifact, newest revision current, and only the window survives.
      assert.strictEqual(last.artifact.artifactId, artifactId);
      assert.strictEqual(last.artifact.currentRevision, total);
      const expected = Array.from(
        { length: THREAD_ARTIFACT_MAX_REVISIONS },
        (_, index) => total - index,
      );
      assert.deepStrictEqual(
        last.revisions.map((entry) => entry.revision),
        expected,
      );
      const fetched = yield* service.get({ threadId, artifactId });
      assert.deepStrictEqual(
        fetched.revisions.map((entry) => entry.revision),
        expected,
      );

      // The dropped revisions' bytes are gone; the oldest kept one is intact.
      assert.isFalse(yield* fileSystem.exists(revisionDirectory(1)));
      assert.isFalse(yield* fileSystem.exists(revisionDirectory(2)));
      const oldestKept = total - THREAD_ARTIFACT_MAX_REVISIONS + 1;
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(revisionDirectory(oldestKept), "notes.md")),
        `revision ${oldestKept}`,
      );
    }),
  );

  it.effect("moves existing default icons to the gear once and leaves supplied icons alone", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-artifacts-icons");
      yield* sql`INSERT INTO projection_threads (thread_id, deleted_at) VALUES (${threadId}, NULL)`;
      const publish = (name: string, iconSvg?: string) =>
        service.publish({
          threadId,
          key: key(name),
          title: name,
          kind: "markdown",
          entryPath: "notes.md",
          files: [
            {
              path: "notes.md",
              contentType: "text/markdown",
              bytes: new TextEncoder().encode("# Notes"),
            },
          ],
          ...(iconSvg ? { iconSvg } : {}),
        });
      const generated = yield* publish("old-default");
      const supplied = yield* publish(
        "own-icon",
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
      );
      const iconPath = (artifactId: string) =>
        path.join(config.artifactsDir, artifactId, "revisions", "1", "icon.svg");
      const generatedIcon = iconPath(generated.artifact.artifactId);
      const versionFile = path.join(config.artifactsDir, ".default-icon-version");

      yield* fileSystem.writeFileString(generatedIcon, "<svg>old letter icon</svg>");
      yield* fileSystem.remove(versionFile, { force: true });
      const suppliedBefore = yield* fileSystem.readFileString(
        iconPath(supplied.artifact.artifactId),
      );
      yield* makeThreadArtifactService;
      expect(yield* fileSystem.readFileString(generatedIcon)).toBe(DEFAULT_ARTIFACT_ICON_SVG);
      expect(yield* fileSystem.readFileString(iconPath(supplied.artifact.artifactId))).toBe(
        suppliedBefore,
      );

      yield* fileSystem.writeFileString(generatedIcon, "<svg>left alone</svg>");
      yield* makeThreadArtifactService;
      expect(yield* fileSystem.readFileString(generatedIcon)).toBe("<svg>left alone</svg>");
    }),
  );

  it.effect("rejects traversal, forged MIME types, module bundles, and deleted owners", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-artifact-confinement");
      yield* insertThread(threadId);

      const traversal = yield* service
        .publish({
          threadId,
          key: key("traversal"),
          title: "Traversal",
          kind: "markdown",
          entryPath: "../private.md",
          files: [
            {
              path: "../private.md",
              contentType: "text/markdown",
              bytes: encoder.encode("private"),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(traversal._tag, "ThreadArtifactInvalidInputError");

      const forgedMime = yield* service
        .publish({
          threadId,
          key: key("forged-mime"),
          title: "Forged MIME",
          kind: "image",
          entryPath: "preview.png",
          files: [
            {
              path: "preview.png",
              contentType: "image/png",
              bytes: encoder.encode("not a png"),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(forgedMime._tag, "ThreadArtifactInvalidInputError");

      const invalidJson = yield* service
        .publish({
          threadId,
          key: key("invalid-json"),
          title: "Invalid JSON",
          kind: "structured",
          entryPath: "data.json",
          files: [
            {
              path: "data.json",
              contentType: "application/json",
              bytes: encoder.encode("{not-json}"),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(invalidJson._tag, "ThreadArtifactInvalidInputError");

      const invalidUtf8 = yield* service
        .publish({
          threadId,
          key: key("invalid-utf8"),
          title: "Invalid UTF-8",
          kind: "markdown",
          entryPath: "README.md",
          files: [
            {
              path: "README.md",
              contentType: "text/markdown",
              bytes: new Uint8Array([0xc3, 0x28]),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(invalidUtf8._tag, "ThreadArtifactInvalidInputError");

      const moduleBundle = yield* service
        .publish({
          threadId,
          key: key("module-bundle"),
          title: "Module bundle",
          kind: "web",
          entryPath: "index.html",
          files: [
            {
              path: "index.html",
              contentType: "text/html",
              bytes: encoder.encode('<script type="module" src="app.js"></script>'),
            },
            {
              path: "app.js",
              contentType: "text/javascript",
              bytes: encoder.encode("export const ready = true;"),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(moduleBundle._tag, "ThreadArtifactInvalidInputError");

      yield* sql`
        UPDATE projection_threads SET deleted_at = '2026-08-21T00:00:00.000Z'
        WHERE thread_id = ${threadId}
      `;
      const deletedOwner = yield* service.list({ threadId }).pipe(Effect.flip);
      assert.strictEqual(deletedOwner._tag, "ThreadArtifactNotFoundError");
    }),
  );

  it.effect("carries video in web bundles at the large-file cap", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const threadId = ThreadId.make("thread-artifact-media");
      yield* insertThread(threadId);
      const page = {
        path: "index.html",
        contentType: "text/html",
        bytes: encoder.encode('<video src="run.mp4" controls playsinline muted></video>'),
      };
      // An MP4 opens with its ftyp box. Past the 5 MB cap for ordinary files, so
      // a recording is held to the image and PDF cap instead.
      const mp4 = new Uint8Array(6 * 1024 * 1024);
      mp4.set([0, 0, 0, 0x20, ...encoder.encode("ftypisom")]);

      const published = yield* service.publish({
        threadId,
        key: key("recordings"),
        title: "Recordings",
        kind: "web",
        entryPath: "index.html",
        files: [page, { path: "run.mp4", contentType: "video/mp4", bytes: mp4 }],
      });
      assert.strictEqual(published.artifact.currentRevision, 1);

      const notAVideo = yield* service
        .publish({
          threadId,
          key: key("recordings"),
          title: "Recordings",
          kind: "web",
          entryPath: "index.html",
          files: [
            page,
            { path: "run.mp4", contentType: "video/mp4", bytes: encoder.encode("<html>") },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(notAVideo._tag, "ThreadArtifactInvalidInputError");
    }),
  );

  it.effect("publishes bounded live snapshots to connected clients", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ThreadArtifactService;
        const threadId = ThreadId.make("thread-artifact-subscription");
        yield* insertThread(threadId);

        const updates = yield* Queue.unbounded<ThreadArtifactStreamItem>();
        yield* service.subscribe({ threadId }).pipe(
          Stream.runForEach((item) => Queue.offer(updates, item)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(updates);
        assert.lengthOf(initial.snapshot.artifacts, 0);

        yield* service.publish({
          threadId,
          key: key("live-preview"),
          title: "Live preview",
          kind: "markdown",
          entryPath: "README.md",
          files: [
            {
              path: "README.md",
              contentType: "text/markdown",
              bytes: encoder.encode("# Live"),
            },
          ],
        });
        const published = yield* Queue.take(updates);
        assert.strictEqual(published.snapshot.artifacts[0]?.artifact.key, "live-preview");
        assert.strictEqual(published.snapshot.artifacts[0]?.revision?.revision, 1);
      }),
    ),
  );

  it.effect("does not let an explicit id retarget another stable key", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const threadId = ThreadId.make("thread-artifact-key-id-conflict");
      yield* insertThread(threadId);
      const first = yield* service.publish({
        threadId,
        key: key("first"),
        title: "First",
        kind: "markdown",
        entryPath: "first.md",
        files: [
          {
            path: "first.md",
            contentType: "text/markdown",
            bytes: encoder.encode("first"),
          },
        ],
      });
      const error = yield* service
        .publish({
          threadId,
          artifactId: ThreadArtifactId.make(first.artifact.artifactId),
          key: key("second"),
          title: "Second",
          kind: "markdown",
          entryPath: "second.md",
          files: [
            {
              path: "second.md",
              contentType: "text/markdown",
              bytes: encoder.encode("second"),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadArtifactInvalidInputError");
    }),
  );

  it.effect("removes immutable bytes and metadata only for deleted-thread cleanup", () =>
    Effect.gen(function* () {
      const service = yield* ThreadArtifactService;
      const sql = yield* SqlClient.SqlClient;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("thread-artifact-deletion-cleanup");
      yield* insertThread(threadId);

      const first = yield* service.publish({
        threadId,
        key: key("cleanup"),
        title: "Cleanup",
        kind: "markdown",
        entryPath: "README.md",
        files: [
          {
            path: "README.md",
            contentType: "text/markdown",
            bytes: encoder.encode("revision one"),
          },
        ],
      });
      yield* service.publish({
        threadId,
        key: key("cleanup"),
        title: "Cleanup",
        kind: "markdown",
        entryPath: "README.md",
        files: [
          {
            path: "README.md",
            contentType: "text/markdown",
            bytes: encoder.encode("revision two"),
          },
        ],
      });
      const artifactDirectory = path.join(config.artifactsDir, first.artifact.artifactId);
      assert.isTrue(yield* fileSystem.exists(artifactDirectory));

      yield* sql`
        UPDATE projection_threads SET deleted_at = '2026-08-21T00:00:00.000Z'
        WHERE thread_id = ${threadId}
      `;
      assert.deepStrictEqual(yield* service.cleanupDeletedThread(threadId), {
        artifactCount: 1,
        revisionCount: 2,
      });
      assert.isFalse(yield* fileSystem.exists(artifactDirectory));
      const remaining = yield* sql<{ readonly value: number }>`
        SELECT COUNT(*) AS value FROM thread_artifacts WHERE thread_id = ${threadId}
      `;
      assert.strictEqual(remaining[0]?.value, 0);
      assert.deepStrictEqual(yield* service.cleanupDeletedThread(threadId), {
        artifactCount: 0,
        revisionCount: 0,
      });
    }),
  );

  it.effect(
    "creates a pending artifact request, fulfills it on publish, and supports revision requests and cancellation",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadArtifactService;
        const threadId = ThreadId.make("thread-artifact-pending-requests");
        yield* insertThread(threadId);

        const pending = yield* service.createPendingRequest({
          threadId,
          description: "A graph of recent quarterly updates",
        });
        assert.strictEqual(pending.artifact.currentRevision, 0);
        assert.strictEqual(pending.revision, null);
        assert.strictEqual(pending.entryResource, null);
        assert.strictEqual(pending.iconResource, null);
        assert.strictEqual(pending.artifact.pendingRequest?.kind, "create");
        assert.strictEqual(pending.artifact.pendingRequest?.requestedTitle, null);

        // Listed and fetchable while work is in progress.
        const listedWhilePending = yield* service.list({ threadId });
        assert.strictEqual(listedWhilePending.artifacts.length, 1);
        assert.strictEqual(
          listedWhilePending.artifacts[0]?.artifact.artifactId,
          pending.artifact.artifactId,
        );
        const fetchedPending = yield* service.get({
          threadId,
          artifactId: pending.artifact.artifactId,
        });
        assert.strictEqual(fetchedPending.artifact.currentRevision, 0);
        assert.strictEqual(fetchedPending.revisions.length, 0);

        // Unpublished pending requests cannot be archived.
        const archiveError = yield* service
          .setArchived({
            threadId,
            artifactId: pending.artifact.artifactId,
            archived: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(archiveError._tag, "ThreadArtifactInvalidInputError");

        // Publishing with the pending artifactId fulfills it, adopts the agent's title/kind/key, and clears pending state.
        const published = yield* service.publish({
          threadId,
          artifactId: pending.artifact.artifactId,
          key: key("quarterly-updates-graph"),
          title: "Quarterly Updates Graph",
          description: "Interactive summary of quarterly updates",
          kind: "markdown",
          entryPath: "summary.md",
          files: [
            {
              path: "summary.md",
              contentType: "text/markdown",
              bytes: encoder.encode("# Quarterly Updates"),
            },
          ],
        });
        assert.strictEqual(published.artifact.artifactId, pending.artifact.artifactId);
        assert.strictEqual(published.artifact.currentRevision, 1);
        assert.strictEqual(published.artifact.title, "Quarterly Updates Graph");
        assert.strictEqual(published.artifact.key, key("quarterly-updates-graph"));
        assert.strictEqual(published.artifact.pendingRequest, null);
        assert.strictEqual(published.revision?.revision, 1);

        // Archived artifacts cannot accept revision requests until restored.
        yield* service.setArchived({
          threadId,
          artifactId: published.artifact.artifactId,
          archived: true,
        });
        const archivedReviseError = yield* service
          .createRevisionRequest({
            threadId,
            artifactId: published.artifact.artifactId,
            description: "Should be rejected while archived",
          })
          .pipe(Effect.flip);
        assert.strictEqual(archivedReviseError._tag, "ThreadArtifactInvalidInputError");
        yield* service.setArchived({
          threadId,
          artifactId: published.artifact.artifactId,
          archived: false,
        });

        // Requesting a revision marks the existing artifact without losing Revision 1.
        const revising = yield* service.createRevisionRequest({
          threadId,
          artifactId: published.artifact.artifactId,
          description: "Add a 30-day rolling average section",
          title: "Quarterly Updates & Trends",
        });
        assert.strictEqual(revising.artifact.currentRevision, 1);
        assert.strictEqual(revising.artifact.pendingRequest?.kind, "revise");
        assert.strictEqual(
          revising.artifact.pendingRequest?.requestedTitle,
          "Quarterly Updates & Trends",
        );

        // Dismissing a revision request clears pending state while keeping the artifact intact.
        const dismissed = yield* service.cancelPendingRequest({
          threadId,
          artifactId: published.artifact.artifactId,
        });
        assert.strictEqual(dismissed.removedArtifact, false);
        const afterDismiss = yield* service.get({
          threadId,
          artifactId: published.artifact.artifactId,
        });
        assert.strictEqual(afterDismiss.artifact.currentRevision, 1);
        assert.strictEqual(afterDismiss.artifact.pendingRequest, null);

        // Requesting a revision again and publishing Revision 2 automatically clears pendingRequest.
        yield* service.createRevisionRequest({
          threadId,
          artifactId: published.artifact.artifactId,
          description: "Add Q4 numbers",
        });
        const rev2 = yield* service.publish({
          threadId,
          artifactId: published.artifact.artifactId,
          key: published.artifact.key,
          title: "Quarterly Updates Graph",
          kind: "markdown",
          entryPath: "summary.md",
          files: [
            {
              path: "summary.md",
              contentType: "text/markdown",
              bytes: encoder.encode("# Quarterly Updates (with Q4)"),
            },
          ],
        });
        assert.strictEqual(rev2.artifact.currentRevision, 2);
        assert.strictEqual(rev2.artifact.pendingRequest, null);

        // Cancelling a pending create removes the placeholder completely.
        const cancelledPending = yield* service.createPendingRequest({
          threadId,
          description: "Temporary artifact to cancel",
        });
        const cancelResult = yield* service.cancelPendingRequest({
          threadId,
          artifactId: cancelledPending.artifact.artifactId,
        });
        assert.strictEqual(cancelResult.removedArtifact, true);
        const listedAfterCancel = yield* service.list({ threadId });
        assert.strictEqual(listedAfterCancel.artifacts.length, 1);
      }),
  );
});
