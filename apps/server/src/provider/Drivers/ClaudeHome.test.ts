// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  materializeClaudeShadowHome,
  resolveClaudeHomeLayout,
  resolveClaudeHomePath,
  syncClaudeAccountFiles,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect(
      "uses the process home and scrubs internal server env when no override is configured",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const resolved = path.resolve(NodeOS.homedir());

          expect(yield* resolveClaudeHomePath({ homePath: "" })).toBe(resolved);
          const env = yield* makeClaudeEnvironment(
            { homePath: "" },
            {
              HOME: resolved,
              T3CODE_AUTH_TOKEN: "secret-auth-token",
              ELECTRON_RUN_AS_NODE: "1",
              NODE_OPTIONS: "--require /tmp/hook.js",
            },
          );
          expect(env.HOME).toBe(resolved);
          expect(env.T3CODE_AUTH_TOKEN).toBeUndefined();
          expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
          expect(env.NODE_OPTIONS).toBeUndefined();
        }),
    );

    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("keeps the shared folder apart from an account's own folder", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const shared = path.join(NodeOS.homedir(), ".claude");
        const account = path.resolve(NodeOS.homedir(), ".claude-accounts/work");

        expect(yield* resolveClaudeHomeLayout({ homePath: "", shadowHomePath: "" }, {})).toEqual({
          sharedConfigPath: shared,
          shadowConfigPath: undefined,
        });
        expect(
          yield* resolveClaudeHomeLayout(
            { homePath: "", shadowHomePath: "~/.claude-accounts/work" },
            { CLAUDE_CONFIG_DIR: "/tmp/ambient" },
          ),
        ).toEqual({ sharedConfigPath: "/tmp/ambient", shadowConfigPath: account });
      }),
    );

    describe("account folders", () => {
      const withFolders = <A, E, R>(
        run: (folders: { shared: string; account: string }) => Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          Effect.promise(() => NodeFSP.mkdtemp(`${NodeOS.tmpdir()}/claude-home-`)),
          (root) =>
            Effect.gen(function* () {
              const shared = `${root}/shared`;
              yield* Effect.promise(() => NodeFSP.mkdir(shared));
              return yield* run({ shared, account: `${root}/accounts/work` });
            }),
          (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
        );

      it.effect("shares conversations and settings but never the login", () =>
        withFolders(({ shared, account }) =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.writeFile(`${shared}/settings.json`, "{}");
              await NodeFSP.writeFile(`${shared}/.credentials.json`, "private");
              await NodeFSP.writeFile(`${shared}/.claude.json`, "private");
            });
            const layout = { sharedConfigPath: shared, shadowConfigPath: account };

            yield* materializeClaudeShadowHome(layout);
            // Runs on every provider rebuild.
            yield* materializeClaudeShadowHome(layout);

            const entries = yield* Effect.promise(() => NodeFSP.readdir(account));
            expect(entries).toContain("projects");
            expect(entries).toContain("settings.json");
            expect(entries).not.toContain(".credentials.json");
            expect(entries).not.toContain(".claude.json");
            const projectsLink = yield* Effect.promise(() =>
              NodeFSP.readlink(`${account}/projects`),
            );
            expect(projectsLink).toBe(`${shared}/projects`);

            yield* Effect.promise(() =>
              NodeFSP.writeFile(`${account}/projects/session.jsonl`, "conversation"),
            );
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(`${shared}/projects/session.jsonl`, "utf8"),
              ),
            ).toBe("conversation");
          }),
        ),
      );

      it.effect("copies settings on Windows, where file links need a privilege", () =>
        withFolders(({ shared, account }) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => NodeFSP.writeFile(`${shared}/settings.json`, "{}"));

            yield* materializeClaudeShadowHome({
              sharedConfigPath: shared,
              shadowConfigPath: account,
            }).pipe(Effect.provideService(HostProcessPlatform, "win32"));

            const settings = yield* Effect.promise(() => NodeFSP.lstat(`${account}/settings.json`));
            expect(settings.isSymbolicLink()).toBe(false);
            const projects = yield* Effect.promise(() => NodeFSP.lstat(`${account}/projects`));
            expect(projects.isSymbolicLink()).toBe(true);
          }),
        ),
      );

      describe("Windows copies of the shared files", () => {
        const FILES = ["settings.json", "settings.local.json", "CLAUDE.md", "keybindings.json"];
        const RECORD = ".solla-shared-files.json";
        const decodeRecord = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ files: Schema.Record(Schema.String, Schema.Unknown) }),
          ),
        );
        const read = (file: string) => Effect.promise(() => NodeFSP.readFile(file, "utf8"));
        const write = (file: string, content: string | Buffer) =>
          Effect.promise(() => NodeFSP.writeFile(file, content));
        const writeAll = (folder: string, content: string) =>
          Effect.forEach(FILES, (file) => write(`${folder}/${file}`, `${content} ${file}`));
        /** What a server start does for one account. */
        const start = (folders: { shared: string; account: string }) =>
          materializeClaudeShadowHome({
            sharedConfigPath: folders.shared,
            shadowConfigPath: folders.account,
          }).pipe(Effect.provideService(HostProcessPlatform, "win32"));
        /** What a health check does while a login has files of its own. */
        const recheck = (folders: { shared: string; account: string }) =>
          syncClaudeAccountFiles({
            sharedConfigPath: folders.shared,
            shadowConfigPath: folders.account,
          }).pipe(Effect.provideService(HostProcessPlatform, "win32"));

        it.effect("follow the shared files while nobody edited them", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "first");
              expect(yield* start(folders)).toEqual([]);
              yield* writeAll(folders.shared, "second");
              expect(yield* start(folders)).toEqual([]);
              for (const file of FILES) {
                expect(yield* read(`${folders.account}/${file}`)).toBe(`second ${file}`);
              }
            }),
          ),
        );

        it.effect("keep an edit, also when the shared file changed too, with one date", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "first");
              yield* start(folders);
              yield* writeAll(folders.account, "edited");
              const kept = yield* start(folders);
              expect(kept.map((entry) => entry.file)).toEqual(FILES);

              yield* writeAll(folders.shared, "second");
              expect(yield* start(folders)).toEqual(kept);
              // A later edit is still the same difference, so no new notice.
              yield* writeAll(folders.account, "edited again");
              expect(yield* start(folders)).toEqual(kept);
              for (const file of FILES) {
                expect(yield* read(`${folders.account}/${file}`)).toBe(`edited again ${file}`);
                expect(yield* read(`${folders.shared}/${file}`)).toBe(`second ${file}`);
              }
            }),
          ),
        );

        it.effect("keep files that already differed before anything was remembered", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => NodeFSP.mkdir(folders.account, { recursive: true }));
              yield* writeAll(folders.shared, "shared");
              yield* writeAll(folders.account, "own");
              // Already the same, so it goes on following the shared file.
              yield* write(`${folders.account}/keybindings.json`, "shared keybindings.json");

              const kept = yield* start(folders);
              expect(kept.map((entry) => entry.file)).toEqual(FILES.slice(0, 3));
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("own CLAUDE.md");

              yield* write(`${folders.shared}/keybindings.json`, "newer");
              expect(yield* start(folders)).toEqual(kept);
              expect(yield* read(`${folders.account}/keybindings.json`)).toBe("newer");
            }),
          ),
        );

        it.effect("are shared again once the account's version is deleted or matches", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "shared");
              yield* start(folders);
              yield* write(`${folders.account}/CLAUDE.md`, "own");
              yield* write(`${folders.account}/settings.json`, "own");
              expect(yield* start(folders)).toHaveLength(2);

              yield* Effect.promise(() => NodeFSP.rm(`${folders.account}/CLAUDE.md`));
              yield* write(`${folders.shared}/settings.json`, "own");
              expect(yield* recheck(folders)).toEqual([]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("shared CLAUDE.md");

              yield* writeAll(folders.shared, "next");
              expect(yield* start(folders)).toEqual([]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("next CLAUDE.md");
              expect(yield* read(`${folders.account}/settings.json`)).toBe("next settings.json");
            }),
          ),
        );

        it.effect("announce a new difference under a new date", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              const own = `${folders.account}/CLAUDE.md`;
              const editAt = (content: string, date: string) =>
                Effect.gen(function* () {
                  yield* write(own, content);
                  const modified = DateTime.toDate(DateTime.makeUnsafe(date));
                  yield* Effect.promise(() => NodeFSP.utimes(own, modified, modified));
                });
              yield* write(`${folders.shared}/CLAUDE.md`, "shared");
              yield* start(folders);
              yield* editAt("own", "2026-01-02T03:04:05.000Z");
              expect(yield* start(folders)).toEqual([
                { file: "CLAUDE.md", since: "2026-01-02T03:04:05.000Z" },
              ]);
              yield* write(own, "shared");
              expect(yield* start(folders)).toEqual([]);
              yield* editAt("own again", "2026-02-02T03:04:05.000Z");
              expect(yield* start(folders)).toEqual([
                { file: "CLAUDE.md", since: "2026-02-02T03:04:05.000Z" },
              ]);
            }),
          ),
        );

        it.effect("copy bytes exactly, including text that isn't UTF-8", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0d, 0x0a]);
              yield* write(`${folders.shared}/CLAUDE.md`, bytes);
              yield* start(folders);
              const copied = yield* Effect.promise(() =>
                NodeFSP.readFile(`${folders.account}/CLAUDE.md`),
              );
              expect(copied.equals(bytes)).toBe(true);
            }),
          ),
        );

        it.effect("stay when the shared file is missing", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "shared");
              yield* start(folders);
              yield* write(`${folders.account}/CLAUDE.md`, "own");
              for (const file of FILES) {
                yield* Effect.promise(() => NodeFSP.rm(`${folders.shared}/${file}`));
              }
              expect(yield* start(folders)).toEqual([]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("own");
              expect(yield* read(`${folders.account}/settings.json`)).toBe("shared settings.json");
            }),
          ),
        );

        it.effect("survive an unreadable record, account file or shared file", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "shared");
              yield* start(folders);
              yield* write(`${folders.account}/${RECORD}`, "{ half a rec");
              yield* Effect.promise(async () => {
                await NodeFSP.rm(`${folders.account}/settings.json`);
                await NodeFSP.mkdir(`${folders.account}/settings.json`);
                await NodeFSP.rm(`${folders.shared}/CLAUDE.md`);
                await NodeFSP.mkdir(`${folders.shared}/CLAUDE.md`);
                await NodeFSP.rm(`${folders.account}/keybindings.json`);
              });

              // The account still loads, and the readable files still sync.
              expect(yield* start(folders)).toEqual([]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("shared CLAUDE.md");
              expect(yield* read(`${folders.account}/keybindings.json`)).toBe(
                "shared keybindings.json",
              );
              yield* write(`${folders.shared}/settings.local.json`, "newer");
              yield* start(folders);
              expect(yield* read(`${folders.account}/settings.local.json`)).toBe("newer");
            }),
          ),
        );

        it.effect("keep what was remembered while the record can't be read", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              const record = `${folders.account}/${RECORD}`;
              yield* write(`${folders.shared}/CLAUDE.md`, "first");
              yield* start(folders);
              yield* write(`${folders.shared}/CLAUDE.md`, "second");
              yield* Effect.promise(async () => {
                await NodeFSP.rename(record, `${record}.aside`);
                await NodeFSP.mkdir(record);
              });
              // Nothing says the copy is Solla's own, so it is kept.
              expect((yield* start(folders)).map((entry) => entry.file)).toEqual(["CLAUDE.md"]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("first");
              yield* Effect.promise(async () => {
                await NodeFSP.rmdir(record);
                await NodeFSP.rename(`${record}.aside`, record);
              });
              expect(yield* start(folders)).toEqual([]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("second");
            }),
          ),
        );

        it.effect.skipIf(process.getuid?.() === 0)(
          "leave the old copy whole when the new one can't be written",
          () =>
            withFolders((folders) =>
              Effect.gen(function* () {
                yield* writeAll(folders.shared, "first");
                yield* start(folders);
                yield* writeAll(folders.shared, "second");
                yield* Effect.promise(() => NodeFSP.chmod(folders.account, 0o500));
                const blocked = yield* start(folders).pipe(
                  Effect.ensuring(Effect.promise(() => NodeFSP.chmod(folders.account, 0o700))),
                );
                expect(blocked).toEqual([]);
                expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("first CLAUDE.md");

                yield* start(folders);
                expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("second CLAUDE.md");
              }),
            ),
        );

        it.effect("ignore the half-written file of a start that was cut off", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "first");
              yield* start(folders);
              // New content goes to a file beside the copy first, so this is
              // all a crash can leave.
              yield* write(`${folders.account}/CLAUDE.md.interrupted.solla-tmp`, "sec");
              yield* writeAll(folders.shared, "second");
              expect(yield* start(folders)).toEqual([]);
              expect(yield* read(`${folders.account}/CLAUDE.md`)).toBe("second CLAUDE.md");
            }),
          ),
        );

        it.effect("never write through a link the person made", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              const elsewhere = `${folders.shared}/../own-rules.md`;
              yield* write(`${folders.shared}/CLAUDE.md`, "shared");
              yield* write(elsewhere, "own rules");
              yield* Effect.promise(async () => {
                await NodeFSP.mkdir(folders.account, { recursive: true });
                await NodeFSP.symlink(elsewhere, `${folders.account}/CLAUDE.md`);
              });
              expect(yield* start(folders)).toEqual([]);
              expect(yield* read(elsewhere)).toBe("own rules");
              const link = yield* Effect.promise(() =>
                NodeFSP.lstat(`${folders.account}/CLAUDE.md`),
              );
              expect(link.isSymbolicLink()).toBe(true);
            }),
          ),
        );

        it.effect("agree when two builds prepare the account at once", () =>
          withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "first");
              yield* start(folders);
              yield* writeAll(folders.shared, "second");
              const both = yield* Effect.all([start(folders), start(folders)], {
                concurrency: "unbounded",
              });
              expect(both).toEqual([[], []]);
              expect(yield* start(folders)).toEqual([]);
              for (const file of FILES) {
                expect(yield* read(`${folders.account}/${file}`)).toBe(`second ${file}`);
              }
              const entries = yield* Effect.promise(() => NodeFSP.readdir(folders.account));
              expect(entries.filter((entry) => entry.endsWith(".solla-tmp"))).toEqual([]);
            }),
          ),
        );

        it.effect("leave sign-in files alone and never log or record contents", () => {
          const logged: Array<unknown> = [];
          return withFolders((folders) =>
            Effect.gen(function* () {
              yield* writeAll(folders.shared, "private words");
              yield* write(`${folders.shared}/.credentials.json`, "shared sign-in");
              yield* write(`${folders.shared}/.claude.json`, "shared sign-in");
              yield* Effect.promise(async () => {
                await NodeFSP.mkdir(`${folders.account}/CLAUDE.md`, { recursive: true });
              });
              yield* write(`${folders.account}/.credentials.json`, "account sign-in");
              yield* start(folders);

              expect(yield* read(`${folders.account}/.credentials.json`)).toBe("account sign-in");
              const entries = yield* Effect.promise(() => NodeFSP.readdir(folders.account));
              expect(entries).not.toContain(".claude.json");
              const record = decodeRecord(yield* read(`${folders.account}/${RECORD}`));
              expect(Object.keys(record.files)).toEqual(
                FILES.filter((file) => file !== "CLAUDE.md"),
              );
              for (const state of Object.values(record.files)) {
                expect(state).toEqual({ copied: expect.stringMatching(/^[0-9a-f]{64}$/) });
              }
              expect(logged).toEqual([
                [
                  "Could not sync a shared Claude file with an account folder",
                  { file: "CLAUDE.md", code: "NOT_A_FILE" },
                ],
              ]);
            }),
          ).pipe(
            Effect.provide(Logger.layer([Logger.make((entry) => void logged.push(entry.message))])),
          );
        });
      });

      it.effect("keep links on macOS and Linux, and a separate file there", () =>
        withFolders(({ shared, account }) =>
          Effect.gen(function* () {
            const layout = { sharedConfigPath: shared, shadowConfigPath: account };
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(account, { recursive: true });
              await NodeFSP.writeFile(`${shared}/settings.json`, "{}");
              await NodeFSP.writeFile(`${shared}/CLAUDE.md`, "shared");
              await NodeFSP.writeFile(`${account}/CLAUDE.md`, "own");
            });
            for (const platform of ["darwin", "linux"] as const) {
              const onPlatform = Effect.provideService(HostProcessPlatform, platform);
              expect(yield* materializeClaudeShadowHome(layout).pipe(onPlatform)).toEqual([]);
              expect(yield* syncClaudeAccountFiles(layout).pipe(onPlatform)).toEqual([]);
            }
            expect(yield* Effect.promise(() => NodeFSP.readlink(`${account}/settings.json`))).toBe(
              `${shared}/settings.json`,
            );
            expect(
              yield* Effect.promise(() => NodeFSP.readFile(`${account}/CLAUDE.md`, "utf8")),
            ).toBe("own");
            expect(yield* Effect.promise(() => NodeFSP.readdir(account))).not.toContain(
              ".solla-shared-files.json",
            );
          }),
        ),
      );

      it.effect("refuses to hide conversations already in the account folder", () =>
        withFolders(({ shared, account }) =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(`${account}/projects`, { recursive: true });
              await NodeFSP.writeFile(`${account}/projects/session.jsonl`, "conversation");
            });

            const failure = yield* materializeClaudeShadowHome({
              sharedConfigPath: shared,
              shadowConfigPath: account,
            }).pipe(Effect.flip);

            expect(failure.message).toContain("already holds Claude conversations");
          }),
        ),
      );

      // An app relaunched by an agent inherits that agent's CLAUDE_CONFIG_DIR,
      // one account's folder, as the shared one (2026-12-08).
      it.effect("links through an account folder given as the shared folder", () =>
        withFolders(({ shared, account }) =>
          Effect.gen(function* () {
            yield* materializeClaudeShadowHome({
              sharedConfigPath: shared,
              shadowConfigPath: account,
            });
            const other = `${account}-other`;

            yield* materializeClaudeShadowHome({
              sharedConfigPath: account,
              shadowConfigPath: other,
            });
            // The account's own folder handed back to it is no longer fatal.
            yield* materializeClaudeShadowHome({
              sharedConfigPath: account,
              shadowConfigPath: account,
            });

            for (const folder of [account, other]) {
              expect(yield* Effect.promise(() => NodeFSP.readlink(`${folder}/projects`))).toBe(
                `${shared}/projects`,
              );
            }
          }),
        ),
      );

      it.effect("keeps a shared folder whose conversations alone live elsewhere", () =>
        withFolders(({ shared, account }) =>
          Effect.gen(function* () {
            const elsewhere = `${shared}-disk/projects`;
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(elsewhere, { recursive: true });
              await NodeFSP.symlink(elsewhere, `${shared}/projects`);
            });

            yield* materializeClaudeShadowHome({
              sharedConfigPath: shared,
              shadowConfigPath: account,
            });

            expect(yield* Effect.promise(() => NodeFSP.readlink(`${account}/todos`))).toBe(
              `${shared}/todos`,
            );
          }),
        ),
      );

      it.effect("refuses an account folder that is the shared folder", () =>
        withFolders(({ shared }) =>
          Effect.gen(function* () {
            const failure = yield* materializeClaudeShadowHome({
              sharedConfigPath: shared,
              shadowConfigPath: shared,
            }).pipe(Effect.flip);

            expect(failure.message).toContain("must be different");
          }),
        ),
      );
    });

    it.effect("separates capability probes by cwd", () =>
      Effect.gen(function* () {
        const config = { binaryPath: "claude", homePath: "" };
        const first = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-a");
        const second = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-b");
        expect(first).not.toBe(second);
      }),
    );

    it.effect("keeps continuation compatible across instances with the same Claude HOME", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolved = path.resolve(NodeOS.homedir());

        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" })).toBe(
          `claude:home:${resolved}`,
        );
      }),
    );
  });
});
