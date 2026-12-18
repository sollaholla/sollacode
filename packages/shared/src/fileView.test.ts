import { describe, expect, it } from "vite-plus/test";

import {
  EXECUTABLE_HEADER_SNIFF_BYTES,
  decodeFileViewPath,
  fileViewPath,
  hasExecutableBinaryHeader,
  hasShellExecutableExtension,
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "./fileView.ts";

describe("fileViewPath", () => {
  it("encodes a POSIX path segment by segment", () => {
    expect(fileViewPath("/Users/me/My Docs/notes #1.md")).toBe(
      "/api/view/Users/me/My%20Docs/notes%20%231.md",
    );
  });

  it("keeps a Windows drive path and normalises its separators", () => {
    expect(fileViewPath("C:\\Users\\me\\a b.txt")).toBe("/api/view/C%3A/Users/me/a%20b.txt");
  });

  it("refuses relative, UNC, and traversing paths", () => {
    expect(fileViewPath("src/index.ts")).toBeNull();
    expect(fileViewPath("./index.ts")).toBeNull();
    expect(fileViewPath("\\\\server\\share\\x")).toBeNull();
    expect(fileViewPath("/Users/me/../etc/passwd")).toBeNull();
  });
});

describe("decodeFileViewPath", () => {
  it("round-trips what fileViewPath produced", () => {
    for (const path of ["/Users/me/My Docs/notes #1.md", "/tmp", "/a/%2F/b"]) {
      expect(decodeFileViewPath(fileViewPath(path)!)).toBe(path);
    }
    expect(decodeFileViewPath(fileViewPath("C:\\Users\\me\\a b.txt")!)).toBe("C:/Users/me/a b.txt");
  });

  it("names the drive root for a bare Windows drive", () => {
    expect(decodeFileViewPath("/api/view/C%3A")).toBe("C:/");
  });

  it("rejects everything the viewer must not resolve", () => {
    expect(decodeFileViewPath("/api/assets/x")).toBeNull();
    expect(decodeFileViewPath("/api/view/")).toBeNull();
    expect(decodeFileViewPath("/api/view/Users/..%2Fetc/passwd")).toBeNull();
    expect(decodeFileViewPath("/api/view/Users/%2e%2e/etc")).toBeNull();
    expect(decodeFileViewPath("/api/view/Users/%00")).toBeNull();
    expect(decodeFileViewPath("/api/view/Users/%E0%A4%A")).toBeNull();
    expect(decodeFileViewPath("/api/view/Users/a%5Cb")).toBeNull();
    expect(decodeFileViewPath("/api/view//server/share/x")).toBeNull();
    expect(decodeFileViewPath("/api/view/%2Fserver%2Fshare%2Fx")).toBeNull();
    expect(decodeFileViewPath("/api/view/%2fserver/share/x")).toBeNull();
  });
});

describe("shell executable and sensitive path guards", () => {
  it("flags shell-executable extensions while allowing passive documents and media", () => {
    for (const path of [
      "/Users/me/app/run.command",
      "/Users/me/app/Tool.app",
      "/Users/me/app/setup.exe",
      "/Users/me/app/build.bat",
      "/Users/me/app/install.pkg",
      "/Users/me/app/deploy.sh",
      "/Users/me/app/launch.terminal",
      "/Users/me/app/site.webloc",
      "/Users/me/app/link.inetloc",
      "/Users/me/app/panel.hta",
      "/Users/me/app/script.js",
      "/Users/me/app/help.chm",
      "/Users/me/app/policy.reg",
      "/Users/me/app/console.msc",
      "/Users/me/app/panel.cpl",
      "/Users/me/app/patch.msp",
      "/Users/me/app/shortcut.url",
      "/Users/me/app/clickonce.appref-ms",
    ]) {
      expect(hasShellExecutableExtension(path)).toBe(true);
    }
    for (const path of [
      "/Users/me/app/design.psd",
      "/Users/me/app/report.docx",
      "/Users/me/app/demo.mov",
      "/Users/me/app/scene.glb",
    ]) {
      expect(hasShellExecutableExtension(path)).toBe(false);
    }
  });

  it("detects ELF, Mach-O, PE/MZ, and executable shebang headers", () => {
    for (const ext of [
      "run.sh",
      "launch.command",
      "script.tool",
      "install.msix",
      "pkg.appx",
      "disk.iso",
      "fix.diagcab",
    ]) {
      expect(hasShellExecutableExtension(ext), ext).toBe(true);
    }
    expect(hasExecutableBinaryHeader(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]))).toBe(
      true,
    );
    expect(hasExecutableBinaryHeader(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]))).toBe(
      true,
    );
    expect(hasExecutableBinaryHeader(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]))).toBe(true);
    const peHeader = new Uint8Array(256).fill(0x20);
    peHeader[0] = 0x4d;
    peHeader[1] = 0x5a;
    new DataView(peHeader.buffer).setUint32(60, 0x80, true);
    peHeader.set([0x50, 0x45, 0x00, 0x00], 0x80);
    expect(hasExecutableBinaryHeader(peHeader)).toBe(true);
    expect(EXECUTABLE_HEADER_SNIFF_BYTES).toBe(4096);
    expect(
      hasExecutableBinaryHeader(
        new TextEncoder().encode("MZ-100 release notes\nPlain UTF-8 markdown.\n"),
        0o644,
      ),
    ).toBe(false);
    expect(hasExecutableBinaryHeader(new Uint8Array([0x23, 0x21, 0x2f, 0x62]), 0o755)).toBe(true);
    expect(hasExecutableBinaryHeader(new Uint8Array([0x23, 0x21, 0x2f, 0x62]), 0o644)).toBe(false);
    expect(hasExecutableBinaryHeader(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 0o644)).toBe(false);
  });

  it("denies sensitive host credential and Solla state files case-insensitively with strict stateDir allowlist", () => {
    const opts = {
      homeDir: "/Users/me",
      baseDir: "/Users/me/.solla-code",
      stateDir: "/Users/me/.solla-code/userdata",
    };
    for (const denied of [
      "/Users/me/.ssh/id_ed25519",
      "/users/me/.ssh/config",
      "/Users/me/.SSH/id_ed25519",
      "/Users/me/.deepcode/settings.json",
      "/Users/me/.deepcode-plus/credentials.json",
      "/Users/me/.kimi-code/credentials/kimi-code.json",
      "/Users/me/.config/muse/auth.json",
      "/Users/me/.gemini/antigravity-cli/credentials.json",
      "/Users/me/.config/glab-cli/config.yml",
      "/Users/me/.azure/accessTokens.json",
      "/Users/me/.solla-code/userdata",
      "/Users/me/.solla-code/userdata/secrets/token",
      "/Users/me/.solla-code/userdata/SECRETS/token",
      "/Users/me/.solla-code/userdata/mcp-tools/thread-1.cjs",
      "/Users/me/.solla-code/userdata/browser-credentials.json",
      "/Users/me/.solla-code/userdata/browser-passkeys.json",
      "/Users/me/.solla-code/userdata/saved-environments.json",
      "/Users/me/.solla-code/userdata/unknown-runtime-file.json",
      "/work/.solla-code/userdata/agents/bot/.t3/userdata/secrets/key",
      "/work/.solla-code/userdata/agents/bot/.solla-code/userdata/state.sqlite",
      "/Users/me/acme/.git",
      "/Users/me/acme/.git/config",
      "/Users/me/acme/.git/hooks/pre-commit",
      "/Users/me/acme/.git.",
      "/Users/me/acme/.GIT::$DATA",
      "/etc/SHADOW",
      "/private/etc/master.passwd",
      "/private/etc/shadow",
      "/private/etc/gshadow",
    ]) {
      expect(isHardDeniedSensitiveHostPath(denied, opts), denied).toBe(true);
    }

    for (const allowed of [
      "/Users/me/proj/report.docx",
      "/Users/me/.solla-code/userdata/agents/research/notes.md",
      "/Users/me/.solla-code/userdata/orchestrator/plan.md",
      "/Users/me/.solla-code/userdata/quick-chat/draft.md",
      "/Users/me/.solla-code/worktrees/feat/README.md",
    ]) {
      expect(isHardDeniedSensitiveHostPath(allowed, opts), allowed).toBe(false);
    }

    for (const forbidden of [
      "/system",
      "/System/Library",
      "/users/me",
      "/USERS/ME",
      "/Users/me/.SSH",
      "/Users/me/acme/.git",
      "/Users/me/acme/.git/hooks",
      "/Users/me/acme/.git.",
      "/Users/me/acme/.GIT::$DATA",
      "/Users/me/.config/git",
      "/Users/me/.config/git/config",
      "/Users/me/.config/fish/conf.d",
      "/Users/me/.config/systemd/user",
      "/Users/me/.local/bin",
      "/Users/me/.bashrc.d",
      "/Users/me/.solla-code/userdata/mcp-tools",
      "/Users/me/Library/Application Support",
      "/Users/me/Library/Application Support/Google/Chrome",
      "/Users/me/Library/Cookies",
      "/Users/me/Library/Group Containers",
      "/Users/me/Library/Mail",
      "/Users/me/Library/Messages",
      "/Users/me/Library/Safari",
      "/Users/me/AppData/Local",
      "C:\\Users",
      "c:/users",
      "/Users/me/AppData/Roaming",
      "C:\\Windows\\System32",
    ]) {
      expect(isForbiddenWorkspaceRootPath(forbidden, opts), forbidden).toBe(true);
    }
    expect(
      isForbiddenWorkspaceRootPath("C:\\Users\\me\\AppData\\Roaming\\Example", {
        homeDir: "C:\\Users\\me",
      }),
    ).toBe(true);
    expect(isForbiddenWorkspaceRootPath("/Users/me/Documents/acme-app", opts)).toBe(false);

    for (const unc of [
      "\\\\server\\share\\file.txt",
      "//server/share/file.txt",
      "\\/server\\share\\file.txt",
      "/\\server/share/file.txt",
      "\\\\?\\UNC\\server\\share\\file.txt",
    ]) {
      expect(isUncPath(unc), unc).toBe(true);
      expect(isHardDeniedSensitiveHostPath(unc, opts), unc).toBe(true);
      expect(isForbiddenWorkspaceRootPath(unc, opts), unc).toBe(true);
      expect(isPathWithinCanonicalRoot(unc, "/server/share"), unc).toBe(false);
      expect(isPathWithinCanonicalRoot("/server/share/file.txt", unc), unc).toBe(false);
    }
    for (const local of ["/Users/me/file.txt", "C:\\Users\\me\\file.txt", "relative/file.txt"]) {
      expect(isUncPath(local), local).toBe(false);
    }
    for (const bundle of [
      "/Users/me/Demo.scptd",
      "/Users/me/Plugin.appex/",
      "/Users/me/Installer.mpkg",
      "/Users/me/Prefs.prefPane",
      "/Users/me/Preview.qlgenerator",
      "/Users/me/Screen.saver",
      "/Users/me/Tool.plugin",
      "/Users/me/Widget.wdgt",
      "/Users/me/Module.bundle",
    ]) {
      expect(hasShellExecutableExtension(bundle), bundle).toBe(true);
    }
  });
});
