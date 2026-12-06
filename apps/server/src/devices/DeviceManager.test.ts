import { describe, expect, it } from "vite-plus/test";

import { prepareDeviceCommandSpawn } from "./DeviceManager.ts";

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
