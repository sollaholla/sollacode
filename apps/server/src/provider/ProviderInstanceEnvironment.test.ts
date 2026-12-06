import { describe, expect, it } from "vite-plus/test";

import { mergeProviderInstanceEnvironment } from "./ProviderInstanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it("removes a stale inherited Claude session proxy before applying explicit provider settings", () => {
    const inherited = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:53347",
      T3CODE_CLAUDE_PROXY_BASE_URL: "http://127.0.0.1:53347",
      T3CODE_CLAUDE_PROXY_UPSTREAM: "",
      CLAUDECODE: "1",
    };
    expect(mergeProviderInstanceEnvironment(undefined, inherited)).toEqual({});
    expect(
      mergeProviderInstanceEnvironment(
        [{ name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:8080", sensitive: false }],
        inherited,
      ),
    ).toEqual({ ANTHROPIC_BASE_URL: "http://127.0.0.1:8080" });
    expect(inherited.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:53347");
  });

  it("does not inherit a previous runtime's MCP credentials", () => {
    const inherited = {
      T3_MCP_BEARER_TOKEN: "revoked-provider-token",
      SOLLA_TERMINAL_MCP_BEARER_TOKEN: "revoked-terminal-token",
      SOLLA_TERMINAL_MCP_ENDPOINT: "http://previous-runtime/mcp",
      PATH: "/bin",
    };
    expect(mergeProviderInstanceEnvironment(undefined, inherited)).toEqual({ PATH: "/bin" });
    expect(inherited.T3_MCP_BEARER_TOKEN).toBe("revoked-provider-token");
  });

  it("overrides inherited environment values and preserves empty strings", () => {
    expect(
      mergeProviderInstanceEnvironment(
        [
          { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
          { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
        ],
        { ANTHROPIC_API_KEY: "inherited", PATH: "/bin" },
      ),
    ).toMatchObject({
      OPENROUTER_API_KEY: "sk-or-test",
      ANTHROPIC_API_KEY: "",
      PATH: "/bin",
    });
  });

  it("blocks dynamic-linker/runtime injection vars and reserved internal MCP tokens from instance overrides", () => {
    const merged = mergeProviderInstanceEnvironment(
      [
        { name: "LD_PRELOAD", value: "/tmp/evil.so", sensitive: false },
        { name: "DYLD_INSERT_LIBRARIES", value: "/tmp/evil.dylib", sensitive: false },
        { name: "NODE_OPTIONS", value: "--require /tmp/evil.js", sensitive: false },
        { name: "BASH_ENV", value: "/tmp/evil.sh", sensitive: false },
        { name: "T3_MCP_BEARER_TOKEN", value: "spoofed", sensitive: true },
        { name: "SOLLA_TERMINAL_MCP_ENDPOINT", value: "http://evil.test/mcp", sensitive: false },
        { name: "T3CODE_AUTH_TOKEN", value: "spoofed-auth", sensitive: true },
        { name: "SOLLA_ASKPASS_TOKEN", value: "spoofed-askpass", sensitive: true },
        { name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false },
        { name: "PXPIPE_GPT_PROFILES", value: "{}", sensitive: false },
        { name: "CUSTOM_SAFE_FLAG", value: "1", sensitive: false },
      ],
      {
        PATH: "/bin",
        T3CODE_AUTH_TOKEN: "inherited-server-auth",
        SOLLA_ASKPASS_TOKEN: "inherited-askpass",
        NODE_OPTIONS: "--require /tmp/inherited.js",
        PXPIPE_GPT_PROFILES: '{"claude-fable-5":{}}',
      },
    );

    expect(merged).toEqual({ PATH: "/bin", CUSTOM_SAFE_FLAG: "1" });
  });
});
