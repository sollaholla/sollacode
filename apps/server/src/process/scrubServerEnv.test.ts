import { describe, expect, it } from "vite-plus/test";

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
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      NODE_OPTIONS: "--require /tmp/inject.js",
      ELECTRON_RUN_AS_NODE: "1",
      APPIMAGE: "/tmp/Solla.AppImage",
    });

    expect(scrubbed).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/me",
    });
  });
});
