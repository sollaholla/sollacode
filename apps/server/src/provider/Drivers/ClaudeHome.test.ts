// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  materializeClaudeShadowHome,
  resolveClaudeHomeLayout,
  resolveClaudeHomePath,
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
