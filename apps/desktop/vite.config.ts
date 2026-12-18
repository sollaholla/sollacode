import { defineConfig } from "vite-plus";

const shouldLaunchElectronAfterPack = process.env.T3CODE_DESKTOP_DEV === "1";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "node scripts/build-preview-annotation-css.mjs && vp pack",
        dependsOn: ["t3#build"],
        cache: true,
        env: ["NODE_ENV", "T3CODE_DESKTOP_DEV"],
        input: [
          "package.json",
          "tsconfig.json",
          "vite.config.ts",
          "src/**",
          "scripts/**",
          "!src/**/*.test.*",
          "!src/preview/AnnotationStyles.generated.ts",
          { pattern: "packages/client-runtime/src/**", base: "workspace" },
          { pattern: "packages/client-runtime/package.json", base: "workspace" },
          { pattern: "packages/contracts/src/**", base: "workspace" },
          { pattern: "packages/contracts/package.json", base: "workspace" },
          { pattern: "packages/shared/src/**", base: "workspace" },
          { pattern: "packages/shared/package.json", base: "workspace" },
          { pattern: "packages/ssh/src/**", base: "workspace" },
          { pattern: "packages/ssh/package.json", base: "workspace" },
          { pattern: "packages/tailscale/src/**", base: "workspace" },
          { pattern: "packages/tailscale/package.json", base: "workspace" },
          { pattern: "pnpm-lock.yaml", base: "workspace" },
          { pattern: "pnpm-workspace.yaml", base: "workspace" },
          "!**/src/**/*.test.*",
        ],
        output: ["dist-electron/**", "src/preview/AnnotationStyles.generated.ts"],
      },
      dev: {
        command:
          "node scripts/build-preview-annotation-css.mjs && cross-env T3CODE_DESKTOP_DEV=1 vp pack --watch",
        dependsOn: ["t3#build"],
        cache: false,
      },
      "dev:bundle": {
        command: "node scripts/build-preview-annotation-css.mjs && vp pack --watch",
        cache: false,
      },
      "dev:electron": {
        command: "node scripts/dev-electron.mjs",
        dependsOn: ["t3#build"],
        cache: false,
      },
    },
  },
  pack: [
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/main.ts", "src/storage-maintenance.ts"],
      clean: true,
      deps: {
        alwaysBundle: (id) => id.startsWith("@t3tools/"),
      },
      ...(shouldLaunchElectronAfterPack ? { onSuccess: "node scripts/dev-electron.mjs" } : {}),
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/preload.ts"],
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/preview-pick-preload.ts"],
      deps: {
        alwaysBundle: (id) => id === "react-grab" || id.startsWith("react-grab/"),
      },
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/preview-pip-preload.ts"],
    },
  ],
});
