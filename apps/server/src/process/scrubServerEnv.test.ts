import { describe, expect, it } from "vite-plus/test";

import { createTerminalSpawnEnv } from "../terminal/manager/shellSpawnEnv.ts";
import { scrubServerProcessEnv } from "./scrubServerEnv.ts";

describe("scrubServerProcessEnv", () => {
  it("strips internal Solla, T3, MCP, Vite, and loader variables while keeping ordinary PATH/HOME", () => {
    const scrubbed = scrubServerProcessEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/me",
      T3CODE_AUTH_TOKEN: "secret-auth-token",
      T3CODE_HOME: "/Users/me/.t3",
      T3_MCP_BEARER_TOKEN: "secret-mcp-token",
      SOLLA_TERMINAL_MCP_BEARER_TOKEN: "secret-terminal-token",
      SOLLA_ASKPASS_TOKEN: "secret-askpass",
      VITE_DEV_URL: "http://localhost:5733",
      LD_PRELOAD: "/tmp/evil.so",
      LD_AUDIT: "/tmp/audit.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      NODE_OPTIONS: "--require /tmp/inject.js",
      NODE_COMPILE_CACHE: "/Users/me/.solla-code/caches/node-compile-cache",
      ELECTRON_RUN_AS_NODE: "1",
      APPIMAGE: "/tmp/Solla.AppImage",
    });

    expect(scrubbed).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/me",
    });
  });
});

describe("createTerminalSpawnEnv scrubbing", () => {
  it("strips internal Solla, T3, MCP, and loader variables while preserving AppImage PATH cleanup and explicit runtimeEnv", () => {
    const spawnEnv = createTerminalSpawnEnv(
      {
        PATH: "/tmp/.mount_Solla/usr/bin:/usr/bin",
        HOME: "/Users/me",
        APPIMAGE: "/opt/Solla.AppImage",
        APPDIR: "/tmp/.mount_Solla",
        T3CODE_AUTH_TOKEN: "secret-auth-token",
        SOLLA_INTERNAL_SECRET: "secret-solla",
        T3_MCP_BEARER_TOKEN: "secret-mcp-token",
        LD_PRELOAD: "/tmp/evil.so",
        LD_AUDIT: "/tmp/audit.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        NODE_OPTIONS: "--require /tmp/inject.js",
        NODE_COMPILE_CACHE: "/Users/me/.solla-code/caches/node-compile-cache",
      },
      {
        SOLLA_API_KEY_ACCOUNT_INSTANCE: "custom-instance",
        SOLLA_TERMINAL_MCP_BEARER_TOKEN: "spoofed-token",
      },
    );

    expect(spawnEnv["PATH"]).toBe("/usr/bin");
    expect(spawnEnv["HOME"]).toBe("/Users/me");
    expect(spawnEnv["SOLLA_API_KEY_ACCOUNT_INSTANCE"]).toBe("custom-instance");
    expect(spawnEnv["APPIMAGE"]).toBeUndefined();
    expect(spawnEnv["APPDIR"]).toBeUndefined();
    expect(spawnEnv["T3CODE_AUTH_TOKEN"]).toBeUndefined();
    expect(spawnEnv["SOLLA_INTERNAL_SECRET"]).toBeUndefined();
    expect(spawnEnv["SOLLA_TERMINAL_MCP_BEARER_TOKEN"]).toBeUndefined();
    expect(spawnEnv["T3_MCP_BEARER_TOKEN"]).toBeUndefined();
    expect(spawnEnv["LD_PRELOAD"]).toBeUndefined();
    expect(spawnEnv["LD_AUDIT"]).toBeUndefined();
    expect(spawnEnv["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    expect(spawnEnv["NODE_OPTIONS"]).toBeUndefined();
    expect(spawnEnv["NODE_COMPILE_CACHE"]).toBeUndefined();
  });
});
