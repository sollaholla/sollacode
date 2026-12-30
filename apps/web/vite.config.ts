// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { playwright } from "@vitest/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Plugin } from "vite-plus";
import pkg from "./package.json" with { type: "json" };
import { precompressAssets } from "./buildPerformance";

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";

import { loadRepoEnv } from "../../scripts/lib/public-config";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);

// Single-origin dev is signalled positively, because it cannot be inferred
// from the absence of VITE_HTTP_URL/VITE_WS_URL: the runner deletes those keys
// but `loadRepoEnv` merges `.env`/`.env.local` *underneath* the process env, so
// a developer with either URL in their `.env` gets it back here. Baking it then
// pins the client to localhost and breaks every non-localhost origin — the
// exact failure single-origin mode exists to prevent, and an invisible one
// since the page still loads.
const isSingleOriginDev = process.env.T3CODE_SINGLE_ORIGIN_DEV === "1";

const port = Number(process.env.PORT ?? 5733);
const explicitHost = process.env.HOST?.trim();
// `tailscale serve` proxies to 127.0.0.1. On macOS, Node resolves `localhost`
// to ::1 and Vite may bind only IPv6, leaving every `vp run dev --share` URL
// returning 502 even though the local page works. Pin the default listener to
// the same loopback address the share layer targets.
const host = explicitHost || "127.0.0.1";
const configuredWsUrl = isSingleOriginDev ? undefined : process.env.VITE_WS_URL?.trim();
const configuredHttpUrl = isSingleOriginDev ? undefined : process.env.VITE_HTTP_URL?.trim();
const configuredHostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";
const configuredAppVersion = process.env.APP_VERSION?.trim() || pkg.version;
const configuredHostedAppUrl = (() => {
  const explicitHostedAppUrl = process.env.VITE_HOSTED_APP_URL?.trim();
  if (explicitHostedAppUrl) {
    return explicitHostedAppUrl;
  }
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return undefined;
})();
const sourcemapEnv = process.env.T3CODE_WEB_SOURCEMAP?.trim().toLowerCase();

// Vite 8.1's experimental bundled dev mode: serves rolldown-bundled chunks in
// dev for much faster startup/reload on large module graphs, with HMR served
// as hot patches. Opt-in while experimental: T3CODE_BUNDLED_DEV=1 pnpm dev:web
const bundledDevEnv = process.env.T3CODE_BUNDLED_DEV?.trim().toLowerCase();
const bundledDev = bundledDevEnv === "1" || bundledDevEnv === "true";

// Production source maps nearly double the deployed web artifact and are not
// used by the app at runtime. Keep them opt-in for maintainer diagnostics.
const buildSourcemap: boolean | "hidden" =
  sourcemapEnv === "1" || sourcemapEnv === "true"
    ? true
    : sourcemapEnv === "hidden"
      ? "hidden"
      : false;

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    // The web runtime suite exercises auth bootstrap, saved environments, and
    // websocket subscription lifecycles, and several tests `await import(...)`
    // something heavy (Lexical) inside the test body. Under the full monorepo
    // run, with every project's workers competing, those take far longer than
    // they do standalone.
    //
    // These MUST be declared here. A project config does not inherit the root
    // `test.testTimeout` through `extends: true` - dropping them fell back to
    // Vitest's own 5s default rather than the root's 60s, and the suite got
    // flakier, not less flaky. 15s was still too tight: two unrelated tests
    // failed intermittently at exactly 15000ms, one of them only because a
    // dynamic import of Lexical had to queue behind 13 other workers.
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
} satisfies TestProjectInlineConfiguration;

// Browser tests measure text in the app's own fonts. In a worktree whose packages link to another
// checkout, the font files sit outside the repo root, where Vite refuses to serve them.
const testFontDirectories = ["inter", "jetbrains-mono"].map((font) =>
  NodeFS.realpathSync(
    NodePath.join(import.meta.dirname, "node_modules/@fontsource-variable", font),
  ),
);

/**
 * Vitest reads the file that calls `vi.mock` from a browser stack trace, where a space is "%20".
 * In a checkout whose path has one it then finds no file for a relative mock and skips it silently.
 */
const mockImporterPathPlugin = {
  name: "t3tools:mock-importer-path",
  enforce: "pre",
  resolveId(source, importer) {
    const browserRoot = encodeURI(import.meta.dirname);
    if (browserRoot === import.meta.dirname || !importer?.includes(browserRoot)) return null;
    const file = decodeURI(importer.slice(importer.indexOf(browserRoot)));
    return this.resolve(source, file, { skipSelf: true });
  },
} satisfies Plugin;

const vibeGeometryTestProject = {
  define: {
    "import.meta.env.VIBE_CODEX_TRACE": JSON.stringify(process.env.VIBE_CODEX_TRACE ?? ""),
    "import.meta.env.VITE_CAPTURE_ONBOARDING_SHOTS": JSON.stringify(
      process.env.VITE_CAPTURE_ONBOARDING_SHOTS ?? "",
    ),
    "import.meta.env.VITE_CAPTURE_ATTACHMENT_SHOTS": JSON.stringify(
      process.env.VITE_CAPTURE_ATTACHMENT_SHOTS ?? "",
    ),
    "import.meta.env.VITE_CAPTURE_INLINE_MENTION_SHOTS": JSON.stringify(
      process.env.VITE_CAPTURE_INLINE_MENTION_SHOTS ?? "",
    ),
    "import.meta.env.VITE_GLOBAL_RULES_SHOTS": JSON.stringify(
      process.env.VITE_GLOBAL_RULES_SHOTS ?? "",
    ),
  },
  extends: true,
  plugins: [mockImporterPathPlugin],
  // Setting `allow` replaces Vite's default, the repo root, so it is listed again here.
  server: { fs: { allow: ["../..", ...testFontDirectories] } },
  test: {
    name: "vibe-geometry",
    setupFiles: ["./test/browserFonts.setup.ts"],
    include: [
      "src/components/vibe/{VibeBoardPage,VibeOverviewPage,VibeReleaseDialog}.test.tsx",
      "src/components/vibe/VibeHostResourcesGeometry.browser.tsx",
      "src/components/vibe/VibeItemDetailPanelAttachmentsGeometry.browser.tsx",
      "src/components/vibe/VibeItemReset.browser.tsx",
      "src/components/vibe/VibeMergeHold.browser.tsx",
      "src/components/vibe/VibeBackgroundLimitNotice.browser.tsx",
      "src/components/vibe/VibeLaneSearch.browser.tsx",
      "src/components/vibe/VibeSteerAttachmentStrip.browser.tsx",
      "src/components/vibe/vibeWindowedCards.browser.tsx",
      "src/components/ui/appConfirm.browser.tsx",
      "src/components/ui/button.browser.tsx",
      "src/components/ui/dialogGeometry.browser.tsx",
      "src/components/onboarding/Onboarding.browser.tsx",
      "src/components/settings/settingsGeometry.browser.tsx",
      "src/components/settings/ResourceTelemetryLabels.browser.tsx",
      "src/components/settings/panels/BackgroundTurnLimitRows.browser.tsx",
      "src/components/settings/panels/GlobalStandingRulesSection.browser.tsx",
      "src/components/settings/SharedUsageSectionGeometry.browser.tsx",
      "src/components/chat/ChatOverviewImages.browser.tsx",
      "src/components/sidebar/v2/SidebarV2RowGeometry.browser.tsx",
      "src/components/NotificationBell.browser.tsx",
      "src/components/TypographyAndIcons.browser.tsx",
      "src/components/chat/RightPanelControls.browser.tsx",
      "src/components/chat/ModelPickerContent.browser.tsx",
      "src/components/chat/ProviderAccountHistoryPanel.browser.tsx",
      "src/components/chat/WorkingTimelineRow.browser.tsx",
      "src/components/chat/SlotWaitTimelineRow.browser.tsx",
      "src/components/chat/TextingNudgeChip.browser.tsx",
      "src/components/chat/VibeComposerLock.browser.tsx",
      "src/components/ComposerInlineMentionGeometry.browser.tsx",
      ...(process.env.VIBE_CODEX_TRACE ? ["src/components/chat/VibeResume.browser.tsx"] : []),
    ],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
    testTimeout: 60_000,
  },
} satisfies TestProjectInlineConfiguration;

function resolveDevProxyTarget(
  backendPort: string | undefined,
  wsUrl: string | undefined,
): string | undefined {
  // Browser dev is single-origin: the backend port is proxied through this
  // server so the app works from any origin (localhost, tailnet, LAN, phone).
  // T3CODE_PORT is set by scripts/dev-runner.ts for every non-desktop mode.
  const port = Number(backendPort?.trim());
  if (Number.isInteger(port) && port > 0) {
    return `http://localhost:${port}/`;
  }

  // dev:desktop still points the renderer straight at the backend, so fall
  // back to deriving the target from the explicit websocket URL.
  if (!wsUrl) {
    return undefined;
  }

  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

const devProxyTarget = resolveDevProxyTarget(process.env.T3CODE_PORT, configuredWsUrl);

// Vite rejects requests whose Host header isn't localhost, which blocks sharing
// a dev server over Tailscale/LAN. Tailnet names are safe to allow wholesale:
// the DNS is controlled by tailscale, so they can't be rebound by an attacker.
// Anything else (ngrok, a LAN IP alias) goes through the env var.
const configuredAllowedHosts = (process.env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);
const allowedHosts = [".ts.net", ...configuredAllowedHosts];

const VENDOR_CHUNK_GROUPS = [
  {
    name: "vendor-react",
    test: /node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(?:react|react-dom|scheduler)[\\/]/,
    priority: 30,
  },
  {
    name: "vendor-effect",
    test: /node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?effect[\\/]/,
    priority: 20,
  },
  {
    name: "vendor-ui",
    test: /node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?@(?:base-ui|floating-ui)[\\/]/,
    priority: 20,
  },
  {
    name: "vendor-router",
    test: /node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?@tanstack[\\/]/,
    priority: 20,
  },
];

export default defineConfig(({ command, mode }) => {
  // `vp run` cached task environments can leave NODE_ENV unset or empty, which
  // causes React/Babel to bundle development builds unless explicitly normalized.
  if (command === "build" && mode === "production") {
    process.env.NODE_ENV = "production";
  }
  return {
    run: {
      tasks: {
        build: {
          command: "vp build --mode production",
          cache: true as const,
          env: [
            "NODE_ENV",
            "APP_VERSION",
            "T3CODE_SINGLE_ORIGIN_DEV",
            "T3CODE_WEB_SOURCEMAP",
            "VITE_WS_URL",
            "VITE_HTTP_URL",
            "VITE_HOSTED_APP_URL",
            "VITE_HOSTED_APP_CHANNEL",
            "VERCEL_ENV",
            "VERCEL_PROJECT_PRODUCTION_URL",
            "VERCEL_URL",
            "T3CODE_CLERK_PUBLISHABLE_KEY",
            "VITE_CLERK_PUBLISHABLE_KEY",
            "T3CODE_CLERK_JWT_TEMPLATE",
            "VITE_CLERK_JWT_TEMPLATE",
            "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
            "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
            "T3CODE_RELAY_URL",
            "VITE_T3CODE_RELAY_URL",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
            "VITE_RELAY_OTLP_TRACES_URL",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
            "VITE_RELAY_OTLP_TRACES_DATASET",
            "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
            "VITE_RELAY_OTLP_TRACES_TOKEN",
            "T3CODE_CLERK_PASSKEY_RP_DOMAINS",
            "T3CODE_WEB_ROUTER_URL",
            "T3CODE_WEB_LATEST_DOMAIN",
            "T3CODE_WEB_NIGHTLY_DOMAIN",
          ],
          untrackedEnv: ["T3CODE_PRECOMPRESS_CACHE", "T3CODE_PRECOMPRESS_CACHE_DIR"],
          input: [
            "index.html",
            "package.json",
            "tsconfig.json",
            "vite.config.ts",
            "buildPerformance.ts",
            "public/**",
            "src/**",
            "!src/**/*.test.*",
            "!src/**/*.browser.*",
            "!src/components/__screenshots__/**",
            { pattern: "packages/contracts/src/**", base: "workspace" as const },
            { pattern: "packages/contracts/package.json", base: "workspace" as const },
            { pattern: "packages/shared/src/**", base: "workspace" as const },
            { pattern: "packages/shared/package.json", base: "workspace" as const },
            { pattern: "packages/client-runtime/src/**", base: "workspace" as const },
            { pattern: "packages/client-runtime/package.json", base: "workspace" as const },
            { pattern: "packages/ssh/src/**", base: "workspace" as const },
            { pattern: "packages/ssh/package.json", base: "workspace" as const },
            { pattern: "packages/tailscale/src/**", base: "workspace" as const },
            { pattern: "packages/tailscale/package.json", base: "workspace" as const },
            { pattern: "scripts/lib/public-config.ts", base: "workspace" as const },
            { pattern: "pnpm-lock.yaml", base: "workspace" as const },
            { pattern: "pnpm-workspace.yaml", base: "workspace" as const },
            { pattern: ".env", base: "workspace" as const },
            { pattern: ".env.local", base: "workspace" as const },
            "!**/src/**/*.test.*",
          ],
          output: [
            "dist/**",
            { pattern: ".solla-cache/web-build-manifest.json", base: "workspace" as const },
          ],
        },
      },
    },
    plugins: [
      tanstackRouter(),
      react(),
      babel({
        // We need to be explicit about the parser options after moving to @vitejs/plugin-react v6.0.0
        // This is because the babel plugin only automatically parses typescript and jsx based on relative paths (e.g. "**/*.ts")
        // whereas the previous version of the plugin parsed all files with a .ts extension.
        // This is causing our packages/ directory to fail to parse, as they are not relative to the CWD.
        parserOpts: { plugins: ["typescript", "jsx"] },
        presets: [reactCompilerPreset()],
      }),
      tailwindcss(),
      precompressAssets(),
    ],
    optimizeDeps: {
      include: [
        "@formkit/auto-animate",
        "@pierre/diffs",
        "@pierre/diffs/editor",
        "@pierre/diffs/react",
        "@pierre/diffs/worker/worker.js",
        "effect/Array",
        "effect/Order",
        "react-dom/client",
      ],
    },
    define: {
      // In dev mode, tell the web app where the WebSocket server lives
      "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
      // Pinned explicitly rather than left to Vite's automatic VITE_ exposure:
      // under single-origin dev this must stay empty even when a `.env`
      // supplies it, so the client falls back to window.location.origin.
      "import.meta.env.VITE_HTTP_URL": JSON.stringify(configuredHttpUrl ?? ""),
      "import.meta.env.VITE_HOSTED_APP_URL": JSON.stringify(configuredHostedAppUrl ?? ""),
      "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(configuredHostedAppChannel),
      "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    experimental: {
      bundledDev,
    },
    server: {
      host,
      port,
      strictPort: true,
      allowedHosts,
      ...(devProxyTarget
        ? {
            // One entry per shared prefix; the server's dev catch-all 404s the
            // same list, so the two sides cannot drift. `/ws` is the app's own
            // socket — Vite's HMR socket is matched separately and exactly
            // (path "/" plus a vite-hmr subprotocol), so the two upgrade
            // handlers don't collide.
            proxy: Object.fromEntries(
              DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
                prefix,
                {
                  target: devProxyTarget,
                  changeOrigin: true,
                  ...(prefix === "/ws" ? { ws: true } : {}),
                },
              ]),
            ),
          }
        : {}),
      // Electron's BrowserWindow needs the HMR socket pinned to an explicit
      // host to connect reliably; dev:desktop is the only mode that sets HOST.
      // Everywhere else, leaving this unset lets the client derive it from the
      // page origin, which is what makes HMR work over Tailscale/LAN instead of
      // failing an attempt against the wrong machine's localhost first.
      // (Vite 8 logs connection state via console.debug — enable "Verbose".)
      ...(explicitHost
        ? {
            hmr: {
              protocol: "ws",
              host: explicitHost,
              clientPort: port,
            },
          }
        : {}),
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      sourcemap: buildSourcemap,
      rolldownOptions: {
        output: {
          // Libraries every chat loads get chunks of their own. A release then
          // changes only the app's chunks, so a phone keeps these cached instead
          // of downloading them again with every update.
          codeSplitting: {
            groups: VENDOR_CHUNK_GROUPS,
          },
        },
      },
    },
    test: {
      projects: [defineProject(unitTestProject), defineProject(vibeGeometryTestProject)],
    },
  };
});
