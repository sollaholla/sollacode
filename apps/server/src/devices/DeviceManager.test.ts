// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { openPrivateDeviceLogFile, prepareDeviceCommandSpawn } from "./DeviceManager.ts";

describe("prepareDeviceCommandSpawn", () => {
  it("escapes cmd.exe metacharacters when invoking Windows .bat/.cmd shims", () => {
    const result = prepareDeviceCommandSpawn(
      "C:\\Android & Tools\\cmdline-tools\\bin\\avdmanager.bat",
      ["create", "avd", "-n", 'Acme & calc | %PATH% !SECRET! "quoted"\\'],
      "win32",
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.shell).toBe(true);
    expect(result.command).toContain("^&");
    expect(result.command).not.toContain(" & ");
    expect(result.args[3]).toContain("^&");
    expect(result.args[3]).toContain("^|");
    expect(result.args[3]).toContain("^%PATH^%");
    expect(result.args[3]).toContain("^!SECRET^!");
    expect(result.args[3]).toContain('\\^"quoted\\^"\\\\');
  });

  it("rejects newline and NUL control characters for Windows .bat/.cmd shims", () => {
    for (const badArg of ["foo\ncalc", "foo\rcalc", "foo\0bar"]) {
      const result = prepareDeviceCommandSpawn("avdmanager.bat", ["list", badArg], "win32");
      expect(result).toEqual({
        ok: false,
        error: "Device command argument contains unsupported control characters.",
      });
    }
  });

  it("passes non-batch executables directly without a shell", () => {
    const winExe = prepareDeviceCommandSpawn("adb.exe", ["devices", "a & b"], "win32");
    expect(winExe).toEqual({
      ok: true,
      command: "adb.exe",
      args: ["devices", "a & b"],
      shell: false,
    });

    const macBin = prepareDeviceCommandSpawn("xcrun", ["simctl", "list"], "darwin");
    expect(macBin).toEqual({
      ok: true,
      command: "xcrun",
      args: ["simctl", "list"],
      shell: false,
    });
  });
});

describe("openPrivateDeviceLogFile", () => {
  effectIt.effect("creates owner-only log directories/files and refuses symlinks", () =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcessPlatform;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "device-log-test-"));
        try {
          const logDir = NodePath.join(root, "devices");
          const opened = await openPrivateDeviceLogFile(logDir, "emulator-Pixel 9", hostPlatform);
          try {
            expect(opened.path).toBe(NodePath.join(logDir, "emulator-Pixel_9.log"));
            if (hostPlatform !== "win32") {
              const dirStat = await NodeFSP.lstat(logDir);
              const fileStat = await NodeFSP.lstat(opened.path);
              expect(dirStat.mode & 0o777).toBe(0o700);
              expect(fileStat.mode & 0o777).toBe(0o600);
            }
          } finally {
            await opened.handle.close();
          }

          if (hostPlatform !== "win32") {
            const victim = NodePath.join(root, "victim.txt");
            await NodeFSP.writeFile(victim, "keep-me", "utf8");
            const symlinkPath = NodePath.join(logDir, "serve-sim-evil.log");
            await NodeFSP.symlink(victim, symlinkPath);
            await expect(
              openPrivateDeviceLogFile(logDir, "serve-sim-evil", hostPlatform),
            ).rejects.toThrow();
            expect(await NodeFSP.readFile(victim, "utf8")).toBe("keep-me");
          }
        } finally {
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      });
    }),
  );
});
