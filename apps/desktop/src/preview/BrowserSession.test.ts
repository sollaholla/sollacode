// @effect-diagnostics nodeBuiltinImport:off - The download test needs a real
// temporary directory, because the handler under test writes to disk
// synchronously inside Electron's will-download callback.
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { beforeEach, vi } from "vite-plus/test";

const { fromPartition, sessions, testUserData } = vi.hoisted(() => ({
  // A path nothing exists at: these tests are about downloads and permissions,
  // and the profile bookkeeping only has to find no folders.
  testUserData: "/nonexistent/solla-browser-session-test",
  fromPartition: vi.fn(),
  sessions: new Map<
    string,
    {
      readonly clearCache: ReturnType<typeof vi.fn>;
      readonly clearStorageData: ReturnType<typeof vi.fn>;
      readonly cookies: { readonly on: ReturnType<typeof vi.fn> };
      readonly getUserAgent: ReturnType<typeof vi.fn>;
      readonly on: ReturnType<typeof vi.fn>;
      readonly setPermissionRequestHandler: ReturnType<typeof vi.fn>;
      readonly setPermissionCheckHandler: ReturnType<typeof vi.fn>;
      readonly setUserAgent: ReturnType<typeof vi.fn>;
      readonly webRequest: {
        readonly onCompleted: ReturnType<typeof vi.fn>;
        readonly onErrorOccurred: ReturnType<typeof vi.fn>;
      };
    }
  >(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => testUserData },
  session: {
    fromPartition,
  },
  // Reporting a finished download raises an OS notification. Saying the
  // platform has none keeps these tests off the real notification centre.
  Notification: { isSupported: () => false },
}));

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as BrowserSession from "./BrowserSession.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { previewBrowserProfileScope } from "./browserProfileScope.ts";
import { serializeDownloadAllowlist } from "./downloadApproval.ts";

const testHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-browser-session-"));

const environmentLayer = DesktopEnvironment.layer({
  dirname: "/repo/apps/desktop/src",
  homeDirectory: testHome,
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: true,
  resourcesPath: "/missing/resources",
  runningUnderArm64Translation: false,
}).pipe(Layer.provide(NodeServices.layer));

const layer = BrowserSession.layer.pipe(
  Layer.provide(environmentLayer),
  Layer.provide(NodeServices.layer),
);

/**
 * The parts of Electron's `DownloadItem` the will-download handler touches.
 *
 * `finish` fires the item's own `done` listener, which is how the handler
 * learns the bytes landed — there is no other way to reach that branch
 * without a real transfer.
 */
function makeDownloadItem(fileName: string, url: string) {
  let savePath = "";
  let done: ((event: unknown, state: string) => void) | null = null;
  return {
    getFilename: () => fileName,
    getURL: () => url,
    setSavePath: (value: string) => {
      savePath = value;
    },
    once: (event: string, listener: (event: unknown, state: string) => void) => {
      if (event === "done") done = listener;
    },
    cancel: () => undefined,
    savedTo: () => savePath,
    finish: (state: string) => done?.({}, state),
  };
}

const registerWillDownload = Effect.fn(function* (
  browserSessions: typeof BrowserSession.BrowserSession.Service,
  scope: string,
) {
  const partition = yield* browserSessions.getPartition(scope);
  yield* browserSessions.getSession(scope);
  const browserSession = sessions.get(partition);
  if (!browserSession) throw new Error("Expected a session for the derived partition");
  const registration = browserSession.on.mock.calls.find(
    ([event]: ReadonlyArray<unknown>) => event === "will-download",
  );
  if (!registration) throw new Error("Expected a will-download registration");
  const handler = registration[1] as (event: unknown, item: unknown, guest: unknown) => void;
  return (item: ReturnType<typeof makeDownloadItem>) => handler({}, item, { id: 7 });
});

/**
 * Where the service under test keeps remembered download answers. Wiped
 * before every test: an "Allow for this domain" in one test is deliberately
 * durable now, so without this it would answer for the next test too.
 */
const allowlistPath = NodePath.join(
  testHome,
  ".solla-code",
  "userdata",
  BrowserSession.DOWNLOAD_ALLOWLIST_FILE_NAME,
);

describe("BrowserSession", () => {
  beforeEach(() => {
    NodeFS.rmSync(allowlistPath, { force: true });
    sessions.clear();
    fromPartition.mockReset();
    fromPartition.mockImplementation((partition: string) => {
      const browserSession = {
        clearCache: vi.fn(() => Promise.resolve()),
        clearStorageData: vi.fn(() => Promise.resolve()),
        cookies: { on: vi.fn() },
        getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/0.0.27"),
        on: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        setUserAgent: vi.fn(),
        webRequest: {
          onCompleted: vi.fn(),
          onErrorOccurred: vi.fn(),
        },
      };
      sessions.set(partition, browserSession);
      return browserSession;
    });
  });

  it.effect("derives deterministic partitions and memoizes sessions", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;

      const partition = yield* browserSessions.getPartition("scope-a");
      const first = yield* browserSessions.getSession("scope-a");
      const second = yield* browserSessions.getSession("scope-a");

      assert.strictEqual(partition, "persist:t3code-preview-f051bb2c68cb7b2fe969");
      assert.strictEqual(first, second);
      assert.strictEqual(fromPartition.mock.calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves Electron's native user agent for browser integrity checks", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      const browserSession = yield* browserSessions.getSession("scope-a");

      assert.strictEqual(browserSession as unknown, sessions.get(partition));
      assert.strictEqual(sessions.get(partition)?.getUserAgent.mock.calls.length, 0);
      assert.strictEqual(sessions.get(partition)?.setUserAgent.mock.calls.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("grants clipboard-sanitized-write through both the request and check handlers", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");

      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);

      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      assert.isFunction(checkHandler);

      const requestAllows = (permission: string): boolean => {
        let granted: boolean | undefined;
        requestHandler(null, permission, (value: boolean) => {
          granted = value;
        });
        assert.isDefined(granted);
        return granted;
      };

      assert.isTrue(
        requestAllows("clipboard-sanitized-write"),
        "request handler should allow clipboard-sanitized-write",
      );
      assert.isTrue(
        checkHandler(null, "clipboard-sanitized-write") as boolean,
        "check handler should allow clipboard-sanitized-write",
      );

      // Sensitive read/privacy permissions (`clipboard-read`, `notifications`,
      // `geolocation`), the stale `clipboard-write` name, and unrelated
      // permissions must stay denied by default for untrusted guest content.
      for (const permission of [
        "clipboard-read",
        "notifications",
        "geolocation",
        "clipboard-write",
        "midi",
      ]) {
        assert.isFalse(requestAllows(permission), `request handler should deny ${permission}`);
        assert.isFalse(
          checkHandler(null, permission) as boolean,
          `check handler should deny ${permission}`,
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("holds a new site's download in staging until the user allows it", () =>
    Effect.gen(function* () {
      // Two things are being protected at once. A save panel means a download
      // only completes if a human clicks Save, so a background agent hung on
      // it — hence the path. But suppressing the panel also removed the only
      // moment a human could refuse, so the first file from a domain waits in
      // a staging folder instead of landing in the workspace.
      const browserSessions = yield* BrowserSession.BrowserSession;
      const downloads: Array<{ readonly webContentsId: number; readonly path: string }> = [];
      browserSessions.onDownload((webContentsId, download) => {
        downloads.push({ webContentsId, path: download.path });
      });
      const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
      browserSessions.onDownloadApproval((_webContentsId, event) => {
        approvalEvents.push(event);
      });
      const willDownload = yield* registerWillDownload(browserSessions, "scope-a");

      const held = makeDownloadItem("moose-render.mp4", "https://grok.com/f/moose-render.mp4");
      willDownload(held);

      const stagedTo = held.savedTo();
      assert.isTrue(
        stagedTo.endsWith(NodePath.join(".pending-approval", "moose-render.mp4")),
        stagedTo,
      );
      const pending = approvalEvents[0];
      assert.strictEqual(pending?.kind, "pending");
      if (pending?.kind !== "pending") throw new Error("Expected a pending approval");
      assert.strictEqual(pending.approval.domain, "grok.com");
      assert.strictEqual(pending.approval.fileName, "moose-render.mp4");

      // The transfer finishes while the question is still on screen. Nothing
      // may be reported as downloaded yet: it is not in the workspace.
      NodeFS.writeFileSync(stagedTo, "bytes");
      held.finish("completed");
      assert.strictEqual(downloads.length, 0);
      assert.isTrue(NodeFS.existsSync(stagedTo));

      yield* browserSessions.answerDownloadApproval(pending.approval.id, "allow-domain");

      assert.strictEqual(downloads.length, 1);
      const landedAt = downloads[0]?.path ?? "";
      assert.isTrue(landedAt.endsWith(NodePath.join("downloads", "moose-render.mp4")), landedAt);
      assert.isTrue(NodeFS.existsSync(landedAt));
      assert.isFalse(NodeFS.existsSync(stagedTo));
      assert.deepStrictEqual(approvalEvents.at(-1), {
        kind: "settled",
        id: pending.approval.id,
      });

      // The answer was about the site, so the next file from it is not asked
      // about again and goes straight where it belongs.
      const trusted = makeDownloadItem("moose-clip.mp4", "https://grok.com/f/moose-clip.mp4");
      willDownload(trusted);
      const trustedPath = trusted.savedTo();
      assert.isTrue(
        trustedPath.endsWith(NodePath.join("downloads", "moose-clip.mp4")),
        trustedPath,
      );
      assert.strictEqual(approvalEvents.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("remembers an allowed site across a restart", () =>
    Effect.gen(function* () {
      // The app relaunches on every update. Answers that only lived in memory
      // meant the same site asked again after each one, which made "Allow for
      // this domain" look like a button that did nothing.
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const persistedAt = NodePath.join(
        environment.stateDir,
        BrowserSession.DOWNLOAD_ALLOWLIST_FILE_NAME,
      );

      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
        browserSessions.onDownloadApproval((_webContentsId, event) => {
          approvalEvents.push(event);
        });
        const willDownload = yield* registerWillDownload(browserSessions, "scope-restart");
        const held = makeDownloadItem("plan.docx", "https://docs.example.com/plan.docx");
        willDownload(held);
        NodeFS.writeFileSync(held.savedTo(), "bytes");
        held.finish("completed");
        const pending = approvalEvents[0];
        if (pending?.kind !== "pending") throw new Error("Expected a pending approval");
        yield* browserSessions.answerDownloadApproval(pending.approval.id, "allow-domain");
      }).pipe(Effect.provide(layer));

      assert.strictEqual(
        NodeFS.readFileSync(persistedAt, "utf8"),
        serializeDownloadAllowlist(["example.com"]),
      );

      // A second service over the same state directory is the restarted app.
      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
        browserSessions.onDownloadApproval((_webContentsId, event) => {
          approvalEvents.push(event);
        });
        const willDownload = yield* registerWillDownload(browserSessions, "scope-restart");
        const trusted = makeDownloadItem("plan-v2.docx", "https://cdn.example.com/plan-v2.docx");
        willDownload(trusted);
        assert.strictEqual(approvalEvents.length, 0);
        assert.isTrue(
          trusted.savedTo().endsWith(NodePath.join("downloads", "plan-v2.docx")),
          trusted.savedTo(),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(environmentLayer)),
  );

  it.effect("forgets every remembered site on request, on disk too", () =>
    Effect.gen(function* () {
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const persistedAt = NodePath.join(
        environment.stateDir,
        BrowserSession.DOWNLOAD_ALLOWLIST_FILE_NAME,
      );

      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
        browserSessions.onDownloadApproval((_webContentsId, event) => {
          approvalEvents.push(event);
        });
        const willDownload = yield* registerWillDownload(browserSessions, "scope-forget");
        const held = makeDownloadItem("a.bin", "https://grok.com/a.bin");
        willDownload(held);
        NodeFS.writeFileSync(held.savedTo(), "bytes");
        held.finish("completed");
        const pending = approvalEvents[0];
        if (pending?.kind !== "pending") throw new Error("Expected a pending approval");
        yield* browserSessions.answerDownloadApproval(pending.approval.id, "allow-domain");
        assert.strictEqual(
          NodeFS.readFileSync(persistedAt, "utf8"),
          serializeDownloadAllowlist(["grok.com"]),
        );

        yield* browserSessions.forgetDownloadDomains();

        // Forgotten for this run: the very next file from the site asks again.
        const again = makeDownloadItem("b.bin", "https://grok.com/b.bin");
        willDownload(again);
        assert.strictEqual(approvalEvents.filter((event) => event.kind === "pending").length, 2);
        assert.strictEqual(
          NodeFS.readFileSync(persistedAt, "utf8"),
          serializeDownloadAllowlist([]),
        );
      }).pipe(Effect.provide(layer));

      // And forgotten for the next run as well.
      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
        browserSessions.onDownloadApproval((_webContentsId, event) => {
          approvalEvents.push(event);
        });
        const willDownload = yield* registerWillDownload(browserSessions, "scope-forget");
        willDownload(makeDownloadItem("c.bin", "https://grok.com/c.bin"));
        assert.strictEqual(approvalEvents.length, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(environmentLayer)),
  );

  it.effect("asks again when the remembered answers cannot be read", () =>
    Effect.gen(function* () {
      // A damaged allowlist must fail toward asking. Silently allowing would
      // turn a corrupt file into a standing grant for whatever it names.
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const persistedAt = NodePath.join(
        environment.stateDir,
        BrowserSession.DOWNLOAD_ALLOWLIST_FILE_NAME,
      );
      NodeFS.mkdirSync(NodePath.dirname(persistedAt), { recursive: true });
      NodeFS.writeFileSync(persistedAt, '{"version":1,"domains":["grok.com"');

      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
        browserSessions.onDownloadApproval((_webContentsId, event) => {
          approvalEvents.push(event);
        });
        const willDownload = yield* registerWillDownload(browserSessions, "scope-corrupt");
        willDownload(makeDownloadItem("a.bin", "https://grok.com/a.bin"));
        assert.strictEqual(approvalEvents.length, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(environmentLayer)),
  );

  it.effect("clears the fallback directory's abandoned holds on start-up", () =>
    Effect.gen(function* () {
      // A tab with no workspace of its own stages into the app's own downloads
      // folder, which nothing ever nominates — so without a start-up sweep
      // those bytes outlive the run that fetched them with nothing to catch
      // them later.
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const fallbackStaging = NodePath.join(
        environment.browserArtifactsDir,
        "downloads",
        ".pending-approval",
      );
      NodeFS.mkdirSync(fallbackStaging, { recursive: true });
      const abandoned = NodePath.join(fallbackStaging, "left-by-a-crash.bin");
      NodeFS.writeFileSync(abandoned, "bytes");

      // Building the service is what runs the sweep, so it has to be built
      // after the abandoned file exists.
      yield* Effect.provide(BrowserSession.BrowserSession, layer);

      assert.isFalse(NodeFS.existsSync(abandoned));
      // Only the environment is provided from outside: the service under test
      // has to be built after the abandoned file exists, or the sweep runs
      // before there is anything to sweep.
    }).pipe(Effect.provide(environmentLayer)),
  );

  it.effect("clears files a crash left staged, but not one still being decided", () =>
    Effect.gen(function* () {
      // Bytes staged for a question nobody ever answered are bytes the user
      // never allowed. A force quit must not leave them in the workspace.
      const browserSessions = yield* BrowserSession.BrowserSession;
      const workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sweep-"));
      const staging = NodePath.join(workspace, ".pending-approval");
      NodeFS.mkdirSync(staging, { recursive: true });
      const orphan = NodePath.join(staging, "left-behind.bin");
      NodeFS.writeFileSync(orphan, "bytes");

      yield* browserSessions.setDownloadDirectory("scope-sweep", workspace);
      assert.isFalse(NodeFS.existsSync(orphan));

      // A hold that is still on screen owns its staged file, so nominating the
      // same workspace again must leave it alone.
      const willDownload = yield* registerWillDownload(browserSessions, "scope-sweep");
      const held = makeDownloadItem("in-flight.bin", "https://grok.com/in-flight.bin");
      willDownload(held);
      const stagedTo = held.savedTo();
      NodeFS.writeFileSync(stagedTo, "bytes");

      yield* browserSessions.setDownloadDirectory("scope-sweep", workspace);
      assert.isTrue(NodeFS.existsSync(stagedTo));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps one computer's download folder out of another computer's profile", () =>
    Effect.gen(function* () {
      // Project and thread ids can match on two computers. The folder set for
      // this one must not catch a download from the other, which sends none.
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const browserSessions = yield* BrowserSession.BrowserSession;
      const workspace = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-two-computers-")),
          ),
        ),
        (directory) =>
          Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      );
      const profile = { kind: "project", projectId: "p1" } as const;
      const localScope = previewBrowserProfileScope("env-local", profile);
      const remoteScope = previewBrowserProfileScope("env-remote", profile);
      const directory = NodePath.join(workspace, "downloads");
      yield* browserSessions.setDownloadDirectory(localScope, directory, "thread-1");
      browserSessions.noteGuestThread(7, "thread-1");

      const stagedFor = Effect.fn(function* (scope: string) {
        const willDownload = yield* registerWillDownload(browserSessions, scope);
        const item = makeDownloadItem("report.pdf", "https://files.example/report.pdf");
        willDownload(item);
        return NodePath.dirname(item.savedTo());
      });
      assert.strictEqual(
        yield* stagedFor(localScope),
        NodePath.join(directory, ".pending-approval"),
      );
      assert.strictEqual(
        yield* stagedFor(remoteScope),
        NodePath.join(
          NodeFS.realpathSync(NodePath.join(environment.browserArtifactsDir, "downloads")),
          ".pending-approval",
        ),
      );
    }).pipe(Effect.provide(Layer.merge(layer, environmentLayer)), Effect.scoped),
  );

  it.effect("keeps nothing on disk when the user denies a download", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const downloads: Array<string> = [];
      browserSessions.onDownload((_webContentsId, download) => {
        downloads.push(download.path);
      });
      const approvalEvents: Array<BrowserSession.DownloadApprovalEvent> = [];
      browserSessions.onDownloadApproval((_webContentsId, event) => {
        approvalEvents.push(event);
      });
      const willDownload = yield* registerWillDownload(browserSessions, "scope-deny");

      const held = makeDownloadItem("payload.bin", "https://evil.test/payload.bin");
      willDownload(held);
      const stagedTo = held.savedTo();
      NodeFS.writeFileSync(stagedTo, "bytes");
      held.finish("completed");

      const pending = approvalEvents[0];
      if (pending?.kind !== "pending") throw new Error("Expected a pending approval");
      yield* browserSessions.answerDownloadApproval(pending.approval.id, "deny");

      assert.strictEqual(downloads.length, 0);
      assert.isFalse(NodeFS.existsSync(stagedTo));
      // And a denial teaches the session nothing: the next file asks again.
      const again = makeDownloadItem("payload.bin", "https://evil.test/payload.bin");
      willDownload(again);
      assert.strictEqual(approvalEvents.filter((event) => event.kind === "pending").length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves partition scope and the platform failure chain", () => {
    const nativeCause = new Error("native digest failed");
    const platformCause = PlatformError.systemError({
      _tag: "Unknown",
      module: "Crypto",
      method: "digest",
      cause: nativeCause,
    });
    const failingCryptoLayer = Layer.succeed(
      Crypto.Crypto,
      Crypto.make({
        randomBytes: (size) => new Uint8Array(size),
        digest: () => Effect.fail(platformCause),
      }),
    );

    return Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const error = yield* browserSessions.getPartition("environment-a").pipe(Effect.flip);

      assert.instanceOf(error, BrowserSession.BrowserSessionPartitionDerivationError);
      assert.isTrue(BrowserSession.isBrowserSessionGetSessionError(error));
      assert.isTrue(BrowserSession.isBrowserSessionError(error));
      assert.equal(error.scope, "environment-a");
      assert.strictEqual(error.cause, platformCause);
      assert.strictEqual(error.cause.reason.cause, nativeCause);
      assert.equal(
        error.message,
        "Failed to derive a desktop preview browser partition for scope environment-a.",
      );
      assert.notInclude(error.message, nativeCause.message);
    }).pipe(
      Effect.provide(
        BrowserSession.layer.pipe(
          Layer.provide(failingCryptoLayer),
          Layer.provide(environmentLayer),
        ),
      ),
    );
  });

  it.effect("preserves session scope, partition, and the Electron failure", () =>
    Effect.gen(function* () {
      const cause = new Error("Electron session failed");
      fromPartition.mockImplementationOnce(() => {
        throw cause;
      });
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("environment-b");
      const error = yield* browserSessions.getSession("environment-b").pipe(Effect.flip);

      assert.instanceOf(error, BrowserSession.BrowserSessionCreationError);
      assert.isTrue(BrowserSession.isBrowserSessionGetSessionError(error));
      assert.isTrue(BrowserSession.isBrowserSessionError(error));
      assert.equal(error.scope, "environment-b");
      assert.equal(error.partition, partition);
      assert.strictEqual(error.cause, cause);
      assert.equal(
        error.message,
        `Failed to create a desktop preview browser session for scope environment-b (partition ${partition}).`,
      );
      assert.notInclude(error.message, cause.message);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("clears storage and cache for every created session", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      yield* browserSessions.getSession("scope-a");
      yield* browserSessions.getSession("scope-b");

      yield* browserSessions.clearCookies();
      yield* browserSessions.clearCache();

      assert.strictEqual(sessions.size, 2);
      for (const browserSession of sessions.values()) {
        assert.strictEqual(browserSession.clearStorageData.mock.calls.length, 1);
        assert.deepEqual(browserSession.clearStorageData.mock.calls[0], [
          {
            storages: ["cookies", "localstorage", "indexdb", "websql", "serviceworkers"],
          },
        ]);
        assert.strictEqual(browserSession.clearCache.mock.calls.length, 1);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("correlates clear failures while still attempting every session", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      yield* browserSessions.getSession("scope-a");
      yield* browserSessions.getSession("scope-b");
      const firstPartition = yield* browserSessions.getPartition("scope-a");
      const secondPartition = yield* browserSessions.getPartition("scope-b");
      const firstSession = sessions.get(firstPartition);
      const secondSession = sessions.get(secondPartition);
      assert.isDefined(firstSession);
      assert.isDefined(secondSession);

      const storageCause = new Error("storage clear failed");
      secondSession.clearStorageData.mockImplementationOnce(() => Promise.reject(storageCause));
      const storageError = yield* browserSessions.clearCookies().pipe(Effect.flip);

      assert.instanceOf(storageError, BrowserSession.BrowserSessionStorageClearError);
      assert.isTrue(BrowserSession.isBrowserSessionError(storageError));
      assert.equal(storageError.partition, secondPartition);
      assert.strictEqual(storageError.cause, storageCause);
      assert.equal(
        storageError.message,
        `Failed to clear desktop preview browser storage for partition ${secondPartition}.`,
      );
      assert.notInclude(storageError.message, storageCause.message);
      for (const browserSession of sessions.values()) {
        assert.strictEqual(browserSession.clearStorageData.mock.calls.length, 1);
      }

      const cacheCause = new Error("cache clear failed");
      firstSession.clearCache.mockImplementationOnce(() => Promise.reject(cacheCause));
      const cacheError = yield* browserSessions.clearCache().pipe(Effect.flip);

      assert.instanceOf(cacheError, BrowserSession.BrowserSessionCacheClearError);
      assert.isTrue(BrowserSession.isBrowserSessionError(cacheError));
      assert.equal(cacheError.partition, firstPartition);
      assert.strictEqual(cacheError.cause, cacheCause);
      assert.equal(
        cacheError.message,
        `Failed to clear the desktop preview browser cache for partition ${firstPartition}.`,
      );
      assert.notInclude(cacheError.message, cacheCause.message);
      for (const browserSession of sessions.values()) {
        assert.strictEqual(browserSession.clearCache.mock.calls.length, 1);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "publishes live webRequest failures, array cf-mitigated headers, and interactive requests while skipping aborted or static 200s",
    () =>
      Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const captured: Array<BrowserSession.BrowserSessionNetworkEvent> = [];
        browserSessions.onNetworkEvent?.((event) => {
          captured.push(event);
        });

        const partition = yield* browserSessions.getPartition("scope-net");
        yield* browserSessions.getSession("scope-net");
        const mockSession = sessions.get(partition)!;
        const onCompleted = mockSession.webRequest.onCompleted.mock.calls[0]?.[0] as (
          details: Record<string, unknown>,
        ) => void;
        const onErrorOccurred = mockSession.webRequest.onErrorOccurred.mock.calls[0]?.[0] as (
          details: Record<string, unknown>,
        ) => void;

        onCompleted({
          webContentsId: 42,
          url: "https://example.com/logo.png",
          method: "GET",
          statusCode: 200,
          resourceType: "image",
          responseHeaders: {},
          timestamp: 1_700_000_000_000,
        });
        onCompleted({
          webContentsId: 42,
          url: "https://example.com/api/items",
          method: "GET",
          statusCode: 200,
          resourceType: "xhr",
          responseHeaders: {},
          timestamp: 1_700_000_001_000,
        });
        onCompleted({
          webContentsId: 42,
          url: "https://example.com/challenge",
          method: "GET",
          statusCode: 200,
          resourceType: "mainFrame",
          responseHeaders: { "cf-mitigated": ["challenge"] },
          timestamp: 1_700_000_002_000,
        });
        onCompleted({
          webContentsId: 42,
          url: "https://example.com/broken.js",
          method: "GET",
          statusCode: 500,
          resourceType: "script",
          responseHeaders: {},
          timestamp: 1_700_000_003_000,
        });
        onErrorOccurred({
          webContentsId: 42,
          url: "https://example.com/cancelled",
          method: "GET",
          error: "net::ERR_ABORTED",
          timestamp: 1_700_000_004_000,
        });
        onErrorOccurred({
          webContentsId: 42,
          url: "https://example.com/offline",
          method: "POST",
          error: "net::ERR_CONNECTION_REFUSED",
          timestamp: 1_700_000_005_000,
        });

        assert.strictEqual(captured.length, 4);
        assert.deepStrictEqual(captured[0], {
          webContentsId: 42,
          entry: {
            url: "https://example.com/api/items",
            method: "GET",
            status: 200,
            failed: false,
            timestamp: "2023-11-14T22:13:21.000Z",
          },
        });
        assert.strictEqual(captured[1]?.entry.cfMitigated, true);
        assert.strictEqual(captured[1]?.entry.failed, false);
        assert.strictEqual(captured[2]?.entry.status, 500);
        assert.strictEqual(captured[2]?.entry.failed, true);
        assert.strictEqual(captured[3]?.entry.status, null);
        assert.strictEqual(captured[3]?.entry.failed, true);
        assert.strictEqual(captured[3]?.entry.errorText, "net::ERR_CONNECTION_REFUSED");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "rejects invalid, UNC, .git, sensitive, forbidden-root, and symlink-escaping download directories without touching disk",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-dl-policy-"));
        const homeDirectory = NodePath.join(tempRoot, "home");
        const baseDir = NodePath.join(homeDirectory, ".solla-code");
        const stateDir = NodePath.join(baseDir, "userdata");
        const sshDir = NodePath.join(homeDirectory, ".ssh");
        const workspace = NodePath.join(homeDirectory, "acme");
        const gitDir = NodePath.join(workspace, ".git");
        const regularFile = NodePath.join(workspace, "notes.txt");
        const linkToSsh = NodePath.join(workspace, "link-ssh");
        const danglingLink = NodePath.join(workspace, "dangling");
        for (const dir of [stateDir, sshDir, gitDir]) {
          NodeFS.mkdirSync(dir, { recursive: true });
        }
        NodeFS.writeFileSync(regularFile, "notes");
        NodeFS.symlinkSync(sshDir, linkToSsh);
        NodeFS.symlinkSync(NodePath.join(tempRoot, "missing-dir"), danglingLink);

        const customEnv = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          homeDirectory,
          baseDir,
          stateDir,
          logDir: NodePath.join(stateDir, "logs"),
          serverSettingsPath: NodePath.join(stateDir, "settings.json"),
          browserArtifactsDir: NodePath.join(stateDir, "browser-artifacts"),
        } as DesktopEnvironment.DesktopEnvironment["Service"]);
        const customLayer = BrowserSession.layer.pipe(
          Layer.provide(customEnv),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const browserSessions = yield* BrowserSession.BrowserSession;
          const forbidden = [
            "relative/downloads",
            "\\\\attacker.example\\share\\downloads",
            "//attacker.example/share/downloads",
            gitDir,
            NodePath.join(gitDir, "downloads"),
            sshDir,
            NodePath.join(sshDir, "downloads"),
            stateDir,
            homeDirectory,
            NodePath.join(homeDirectory, "downloads"),
            "/",
            regularFile,
            linkToSsh,
            danglingLink,
            NodePath.join(workspace, "missing-a", "missing-b"),
          ];
          for (const badDir of forbidden) {
            const err = yield* browserSessions
              .setDownloadDirectory("scope-policy", badDir)
              .pipe(Effect.flip);
            assert.strictEqual(err._tag, "BrowserSessionDownloadDirectoryError");
          }
          assert.isFalse(NodeFS.existsSync(NodePath.join(sshDir, ".pending-approval")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(gitDir, ".pending-approval")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, ".pending-approval")));

          // A new `<workspace>/downloads` subfolder under a valid workspace succeeds.
          const workspaceDownloads = NodePath.join(workspace, "downloads");
          yield* browserSessions.setDownloadDirectory("scope-policy", workspaceDownloads);
          assert.isTrue(NodeFS.existsSync(NodePath.join(workspaceDownloads, ".pending-approval")));

          // A malicious `.pending-approval` symlink inside a valid downloads directory
          // must be refused before any mkdir, readdir, or recursive sweep touches the target.
          const victimDir = NodePath.join(tempRoot, "victim");
          NodeFS.mkdirSync(victimDir, { recursive: true });
          const victimFile = NodePath.join(victimDir, "keep-me.txt");
          NodeFS.writeFileSync(victimFile, "precious");
          const hostileDownloads = NodePath.join(workspace, "hostile-downloads");
          NodeFS.mkdirSync(hostileDownloads, { recursive: true });
          NodeFS.symlinkSync(victimDir, NodePath.join(hostileDownloads, ".pending-approval"));
          const symlinkStagingErr = yield* browserSessions
            .setDownloadDirectory("scope-policy", hostileDownloads)
            .pipe(Effect.flip);
          assert.strictEqual(symlinkStagingErr._tag, "BrowserSessionDownloadDirectoryError");
          assert.isTrue(NodeFS.existsSync(victimFile));

          const fileStagingDownloads = NodePath.join(workspace, "file-staging-downloads");
          NodeFS.mkdirSync(fileStagingDownloads, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(fileStagingDownloads, ".pending-approval"), "not-dir");
          const fileStagingErr = yield* browserSessions
            .setDownloadDirectory("scope-policy", fileStagingDownloads)
            .pipe(Effect.flip);
          assert.strictEqual(fileStagingErr._tag, "BrowserSessionDownloadDirectoryError");

          // Swapping `.pending-approval` for a symlink after a held download starts must
          // never unlink files inside the symlink target on Deny or transfer cancellation.
          const swapVictim = NodePath.join(tempRoot, "swap-victim");
          NodeFS.mkdirSync(swapVictim, { recursive: true });
          const victimPayload = NodePath.join(swapVictim, "payload.bin");
          NodeFS.writeFileSync(victimPayload, "do-not-delete");

          const swapWorkspace = NodePath.join(workspace, "swap-downloads");
          yield* browserSessions.setDownloadDirectory("scope-swap", swapWorkspace);
          const swapApprovals: Array<BrowserSession.DownloadApprovalEvent> = [];
          browserSessions.onDownloadApproval((_webContentsId, event) => {
            swapApprovals.push(event);
          });
          const swapWillDownload = yield* registerWillDownload(browserSessions, "scope-swap");

          const deniedHeld = makeDownloadItem("payload.bin", "https://untrusted.test/payload.bin");
          swapWillDownload(deniedHeld);
          const swapStaging = NodePath.join(swapWorkspace, ".pending-approval");
          NodeFS.rmSync(swapStaging, { recursive: true, force: true });
          NodeFS.symlinkSync(swapVictim, swapStaging);
          const pendingSwap = swapApprovals.find((e) => e.kind === "pending");
          if (pendingSwap?.kind !== "pending") throw new Error("Expected pending approval");
          yield* browserSessions.answerDownloadApproval(pendingSwap.approval.id, "deny");
          assert.isTrue(NodeFS.existsSync(victimPayload));

          // Re-create a real staging dir, start another held download, swap again, and cancel.
          NodeFS.unlinkSync(swapStaging);
          NodeFS.mkdirSync(swapStaging, { recursive: true });
          const cancelledHeld = makeDownloadItem(
            "payload.bin",
            "https://untrusted.test/payload.bin",
          );
          swapWillDownload(cancelledHeld);
          NodeFS.rmSync(swapStaging, { recursive: true, force: true });
          NodeFS.symlinkSync(swapVictim, swapStaging);
          cancelledHeld.finish("cancelled");
          // Deterministically await all background staging removal promises before asserting.
          yield* browserSessions.flushPendingDownloadCleanups!();
          assert.isTrue(NodeFS.existsSync(victimPayload));

          // Files created in a workspace AFTER `setDownloadDirectory` must not be overwritten
          // by subsequent allowlisted downloads of the same filename.
          const dedupWorkspace = NodePath.join(workspace, "dedup-downloads");
          yield* browserSessions.setDownloadDirectory("scope-dedup", dedupWorkspace);
          const dedupApprovals: Array<BrowserSession.DownloadApprovalEvent> = [];
          browserSessions.onDownloadApproval((_webContentsId, event) => {
            dedupApprovals.push(event);
          });
          const dedupWillDownload = yield* registerWillDownload(browserSessions, "scope-dedup");
          const firstAllow = makeDownloadItem("seed.txt", "https://trusted.example/seed.txt");
          dedupWillDownload(firstAllow);
          NodeFS.writeFileSync(firstAllow.savedTo(), "seed");
          firstAllow.finish("completed");
          const allowPending = dedupApprovals.find((e) => e.kind === "pending");
          if (allowPending?.kind !== "pending") throw new Error("Expected pending approval");
          yield* browserSessions.answerDownloadApproval(allowPending.approval.id, "allow-domain");

          const postNominationFile = NodePath.join(dedupWorkspace, "report.txt");
          NodeFS.writeFileSync(postNominationFile, "keep-existing-content");
          const secondDownload = makeDownloadItem(
            "report.txt",
            "https://trusted.example/report.txt",
          );
          dedupWillDownload(secondDownload);
          assert.strictEqual(NodePath.basename(secondDownload.savedTo()), "report (1).txt");
          assert.strictEqual(
            NodeFS.readFileSync(postNominationFile, "utf8"),
            "keep-existing-content",
          );
          // Releasing finished/deleted paths from `inFlightDownloadPaths` prevents unbounded
          // growth and lets a deleted filename be reused cleanly.
          secondDownload.finish("completed");
          NodeFS.unlinkSync(postNominationFile);
          const thirdDownload = makeDownloadItem(
            "report.txt",
            "https://trusted.example/report.txt",
          );
          dedupWillDownload(thirdDownload);
          assert.strictEqual(NodePath.basename(thirdDownload.savedTo()), "report.txt");
          thirdDownload.finish("completed");

          // If `setSavePath` throws on an approved download, `inFlightDownloadPaths` must not
          // retain the path and block subsequent downloads from using the un-suffixed name.
          const throwingApproved = makeDownloadItem(
            "clean.txt",
            "https://trusted.example/clean.txt",
          );
          throwingApproved.setSavePath = () => {
            throw new Error("simulated setSavePath failure");
          };
          dedupWillDownload(throwingApproved);
          const cleanRetry = makeDownloadItem("clean.txt", "https://trusted.example/clean.txt");
          dedupWillDownload(cleanRetry);
          assert.strictEqual(NodePath.basename(cleanRetry.savedTo()), "clean.txt");
          cleanRetry.finish("completed");

          // If a held download fails pre-rename (e.g. staged file disappeared before approval),
          // `settleHeldDownload`'s `finally` must release `stagingPath` from `inFlightDownloadPaths`.
          const pendingApprovals: Array<string> = [];
          browserSessions.onDownloadApproval((_wcId, event) => {
            if (event.kind === "pending") pendingApprovals.push(event.approval.id);
          });
          const preRenameFailItem = makeDownloadItem(
            "pre-rename.txt",
            "https://untrusted.example/pre-rename.txt",
          );
          dedupWillDownload(preRenameFailItem);
          const firstStagingPath = preRenameFailItem.savedTo();
          assert.strictEqual(NodePath.basename(firstStagingPath), "pre-rename.txt");
          // Finish without creating the staged file on disk so `lstat` fails before `rename`.
          preRenameFailItem.finish("completed");
          const failedId = pendingApprovals.at(-1);
          assert.isDefined(failedId);
          yield* browserSessions.answerDownloadApproval(failedId!, "allow-once");

          const secondHeldItem = makeDownloadItem(
            "pre-rename.txt",
            "https://untrusted.example/pre-rename.txt",
          );
          dedupWillDownload(secondHeldItem);
          assert.strictEqual(secondHeldItem.savedTo(), firstStagingPath);
          secondHeldItem.finish("cancelled");
          yield* browserSessions.flushPendingDownloadCleanups?.() ?? Effect.void;

          // Concurrent settlement of two held downloads with the same filename must
          // never overwrite each other on POSIX — both must survive with distinct names.
          const concurrentEvents: Array<{ kind: string; id: string }> = [];
          browserSessions.onDownloadApproval((_wcId, event) => {
            if (event.kind === "pending") {
              concurrentEvents.push({ kind: event.kind, id: event.approval.id });
            } else {
              concurrentEvents.push({ kind: event.kind, id: event.id });
            }
          });
          const concurrentA = makeDownloadItem(
            "concurrent.txt",
            "https://untrusted.example/concurrent-a.txt",
          );
          const concurrentB = makeDownloadItem(
            "concurrent.txt",
            "https://untrusted.example/concurrent-b.txt",
          );
          dedupWillDownload(concurrentA);
          dedupWillDownload(concurrentB);
          NodeFS.writeFileSync(concurrentA.savedTo(), "first-payload");
          NodeFS.writeFileSync(concurrentB.savedTo(), "second-payload");
          concurrentA.finish("completed");
          concurrentB.finish("completed");
          const [idA, idB] = concurrentEvents
            .filter((e) => e.kind === "pending")
            .slice(-2)
            .map((e) => e.id);
          assert.isDefined(idA);
          assert.isDefined(idB);
          yield* Effect.all(
            [
              browserSessions.answerDownloadApproval(idA!, "allow-once"),
              browserSessions.answerDownloadApproval(idB!, "allow-once"),
            ],
            { concurrency: "unbounded" },
          );
          const landedOne = NodePath.join(dedupWorkspace, "concurrent.txt");
          const landedTwo = NodePath.join(dedupWorkspace, "concurrent (1).txt");
          assert.isTrue(NodeFS.existsSync(landedOne));
          assert.isTrue(NodeFS.existsSync(landedTwo));
          assert.deepStrictEqual(
            [
              NodeFS.readFileSync(landedOne, "utf8"),
              NodeFS.readFileSync(landedTwo, "utf8"),
            ].toSorted(),
            ["first-payload", "second-payload"],
          );

          // If `item.once("done")` throws AFTER `item.setSavePath(stagingPath)`, the held
          // transfer must be cancelled, no pending approval card may be left orphaned,
          // and `inFlightDownloadPaths` must be released immediately.
          const beforeThrowPendingCount = concurrentEvents.filter(
            (e) => e.kind === "pending",
          ).length;
          const throwingOnceItem = makeDownloadItem(
            "abort-on-once.txt",
            "https://untrusted.example/abort-on-once.txt",
          );
          let cancelCount = 0;
          throwingOnceItem.cancel = () => {
            cancelCount += 1;
          };
          throwingOnceItem.once = () => {
            throw new Error("simulated listener failure");
          };
          dedupWillDownload(throwingOnceItem);
          assert.strictEqual(cancelCount, 1);
          assert.strictEqual(
            concurrentEvents.filter((e) => e.kind === "pending").length,
            beforeThrowPendingCount,
          );
          yield* browserSessions.flushPendingDownloadCleanups?.() ?? Effect.void;
          const afterThrowItem = makeDownloadItem(
            "abort-on-once.txt",
            "https://untrusted.example/abort-on-once.txt",
          );
          dedupWillDownload(afterThrowItem);
          assert.strictEqual(NodePath.basename(afterThrowItem.savedTo()), "abort-on-once.txt");
          afterThrowItem.finish("cancelled");
          yield* browserSessions.flushPendingDownloadCleanups?.() ?? Effect.void;
        }).pipe(Effect.provide(customLayer));

        // Canonicalizing `fallbackDownloadsDir` keeps deduplication accurate even
        // when `browserArtifactsDir` sits behind a symlink.
        const realArtifactsDir = NodePath.join(tempRoot, "real-artifacts");
        const symlinkArtifactsDir = NodePath.join(tempRoot, "symlink-artifacts");
        NodeFS.mkdirSync(NodePath.join(realArtifactsDir, "downloads"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(realArtifactsDir, "downloads", "invoice.pdf"),
          "existing-fallback",
        );
        NodeFS.symlinkSync(realArtifactsDir, symlinkArtifactsDir);
        const fallbackEnv = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          homeDirectory,
          baseDir,
          stateDir,
          logDir: NodePath.join(stateDir, "logs"),
          serverSettingsPath: NodePath.join(stateDir, "settings.json"),
          browserArtifactsDir: symlinkArtifactsDir,
        } as DesktopEnvironment.DesktopEnvironment["Service"]);
        const fallbackLayer = BrowserSession.layer.pipe(
          Layer.provide(fallbackEnv),
          Layer.provide(NodeServices.layer),
        );
        yield* Effect.gen(function* () {
          const browserSessions = yield* BrowserSession.BrowserSession;
          const fallbackWillDownload = yield* registerWillDownload(
            browserSessions,
            "scope-fallback-dedup",
          );
          const item = makeDownloadItem("invoice.pdf", "https://trusted.example/invoice.pdf");
          fallbackWillDownload(item);
          assert.strictEqual(
            item.savedTo(),
            NodePath.join(NodeFS.realpathSync(realArtifactsDir), "downloads", "invoice (1).pdf"),
          );
        }).pipe(Effect.provide(fallbackLayer));
      }),
  );
});

describe("isAppTabAudioCapture", () => {
  // Chromium's request for the app capturing a guest tab's sound, as logged
  // from Electron 41: it arrives at the guest's session with the app window
  // as the security origin and no media types.
  const appCapture = {
    isMainFrame: true,
    mediaTypes: [],
    requestingUrl: "https://www.youtube.com/watch?v=example",
    securityOrigin: "sollacode://app",
  };

  it("lets the app capture a tab's sound for a remote listener", () => {
    assert.isTrue(BrowserSession.isAppTabAudioCapture("media", appCapture));
    assert.isTrue(
      BrowserSession.isAppTabAudioCapture("media", {
        ...appCapture,
        securityOrigin: "t3code-dev://app",
      }),
    );
  });

  it("still refuses a page's own microphone or camera", () => {
    assert.isFalse(
      BrowserSession.isAppTabAudioCapture("media", {
        ...appCapture,
        mediaTypes: ["audio"],
        securityOrigin: "https://www.youtube.com",
      }),
    );
    assert.isFalse(
      BrowserSession.isAppTabAudioCapture("media", { ...appCapture, mediaTypes: ["video"] }),
    );
    assert.isFalse(BrowserSession.isAppTabAudioCapture("geolocation", appCapture));
    assert.isFalse(
      BrowserSession.isAppTabAudioCapture("media", { ...appCapture, securityOrigin: "not a url" }),
    );
    assert.isFalse(BrowserSession.isAppTabAudioCapture("media", undefined));
  });
});
