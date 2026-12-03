import { describe, expect, it } from "vite-plus/test";

import { CODE_LANGUAGES, detectCodeLanguage, loadCodeLanguageExtension } from "./languageRegistry";

describe("languageRegistry", () => {
  it("detects languages from file extensions and special filenames", () => {
    expect(detectCodeLanguage("src/app.tsx").id).toBe("tsx");
    expect(detectCodeLanguage("src/server.mts").id).toBe("typescript");
    expect(detectCodeLanguage("scripts/build.py").id).toBe("python");
    expect(detectCodeLanguage("crates/core/src/lib.rs").id).toBe("rust");
    expect(detectCodeLanguage("cmd/main.go").id).toBe("go");
    expect(detectCodeLanguage("docker/Dockerfile.prod").id).toBe("dockerfile");
    expect(detectCodeLanguage(".env.local").id).toBe("shell");
    expect(detectCodeLanguage("Cargo.toml").id).toBe("toml");
    expect(detectCodeLanguage("README.unknownext").id).toBe("plaintext");
  });

  it("lazily loads language extensions on demand and caches them", async () => {
    const tsExt1 = await loadCodeLanguageExtension("typescript");
    const tsExt2 = await loadCodeLanguageExtension("typescript");
    expect(tsExt1).toBe(tsExt2);

    const pyExt = await loadCodeLanguageExtension("python");
    expect(pyExt).toBeTruthy();

    const shellExt = await loadCodeLanguageExtension("shell");
    expect(shellExt).toBeTruthy();

    expect(CODE_LANGUAGES.length).toBeGreaterThanOrEqual(25);
  });
});
