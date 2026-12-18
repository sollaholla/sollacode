import "vite-plus/test/config";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";
import packageJson from "./package.json" with { type: "json" };

const bundledPackagePrefixes = [
  "@pierre/diffs",
  "@t3tools/",
  "@xterm/",
  "effect-acp",
  "effect-codex-app-server",
];

export function shouldBundleCliDependency(id: string): boolean {
  return bundledPackagePrefixes.some((prefix) => id.startsWith(prefix));
}

export function shouldEmitSourceMaps(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

const repoEnv = loadRepoEnv();
const cliBuildChannel = packageJson.version.includes("-nightly.") ? "nightly" : "latest";

export default mergeConfig(
  baseConfig,
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@t3tools/web#build"],
          cache: true,
          env: [
            "NODE_ENV",
            "T3CODE_BUILD_SOURCEMAPS",
            "T3CODE_RELAY_URL",
            "VITE_T3CODE_RELAY_URL",
            "T3CODE_CLERK_PUBLISHABLE_KEY",
            "VITE_CLERK_PUBLISHABLE_KEY",
            "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
            "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
            "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
            "VITE_RELAY_OTLP_TRACES_URL",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
            "VITE_RELAY_OTLP_TRACES_DATASET",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
            "VITE_RELAY_OTLP_TRACES_TOKEN",
          ],
          input: [
            "package.json",
            "tsconfig.json",
            "vite.config.ts",
            "src/**",
            "scripts/**",
            "resources/**",
            "!src/**/*.test.*",
            "!scripts/**/*.test.*",
            { pattern: ".solla-cache/web-build-manifest.json", base: "workspace" },
            { pattern: "assets/dev/**", base: "workspace" },
            { pattern: "packages/contracts/src/**", base: "workspace" },
            { pattern: "packages/contracts/package.json", base: "workspace" },
            { pattern: "packages/shared/src/**", base: "workspace" },
            { pattern: "packages/shared/package.json", base: "workspace" },
            { pattern: "packages/tailscale/src/**", base: "workspace" },
            { pattern: "packages/tailscale/package.json", base: "workspace" },
            { pattern: "packages/effect-acp/src/**", base: "workspace" },
            { pattern: "packages/effect-acp/package.json", base: "workspace" },
            { pattern: "packages/effect-codex-app-server/src/**", base: "workspace" },
            { pattern: "packages/effect-codex-app-server/package.json", base: "workspace" },
            { pattern: "scripts/lib/brand-assets.ts", base: "workspace" },
            { pattern: "scripts/lib/public-config.ts", base: "workspace" },
            { pattern: "scripts/lib/resolve-catalog.ts", base: "workspace" },
            { pattern: "pnpm-lock.yaml", base: "workspace" },
            { pattern: "pnpm-workspace.yaml", base: "workspace" },
            { pattern: ".env", base: "workspace" },
            { pattern: ".env.local", base: "workspace" },
            "!**/src/**/*.test.*",
          ],
          output: ["dist/**"],
        },
      },
    },
    pack: {
      entry: ["src/bin.ts", "src/durableJobSupervisor.ts"],
      outDir: "dist",
      // Published source maps more than double the server package transfer.
      // Keep them available for diagnostic builds without shipping them to
      // every install by default.
      sourcemap: shouldEmitSourceMaps(process.env.T3CODE_BUILD_SOURCEMAPS),
      clean: true,
      deps: {
        alwaysBundle: shouldBundleCliDependency,
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      define: {
        __T3CODE_BUILD_CHANNEL__: JSON.stringify(cliBuildChannel),
        __T3CODE_BUILD_RELAY_URL__: JSON.stringify(repoEnv.T3CODE_RELAY_URL?.trim() ?? ""),
        __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(
          repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() ?? "",
        ),
        __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: JSON.stringify(
          repoEnv.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() ?? "",
        ),
      },
    },
    test: {
      // The server suite exercises sqlite, git, temp worktrees, and orchestration
      // runtimes heavily. Running files in parallel introduces load-sensitive flakes.
      fileParallelism: false,
      // Server integration tests exercise sqlite, git, and orchestration together.
      // Under package-wide runs they can exceed the default budget on loaded CI hosts.
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
