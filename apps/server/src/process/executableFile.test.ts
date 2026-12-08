// @effect-diagnostics nodeBuiltinImport:off - Tests exercise native process launch.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createExecutableConfirmations,
  executableLaunchKind,
  isBinaryExecutableFile,
  isExecutablePreviewFile,
} from "./executableFile.ts";

const windowsExe = Buffer.alloc(128);
windowsExe.write("MZ");
windowsExe.writeUInt32LE(64, 60);
windowsExe.write("PE\0\0", 64);
windowsExe.writeUInt16LE(2, 86);

describe("executable links", () => {
  it("offers a Windows executable only on its host OS", () => {
    expect(executableLaunchKind("win32", "C:/Build/Example.EXE", windowsExe, 0)).toBe("windows");
    expect(executableLaunchKind("darwin", "/tmp/Example.EXE", windowsExe, 0o755)).toBe(
      "unsupported",
    );
    expect(executableLaunchKind("win32", "C:/Build/Example.EXE", Buffer.from("text"), 0)).toBe(
      "unsupported",
    );
    expect(isExecutablePreviewFile("disguised.txt", windowsExe, 0)).toBe(true);
    expect(isBinaryExecutableFile("disguised.txt", windowsExe, 0)).toBe(true);
    const mzPlainText = Buffer.from("MZ-100 release notes\nPlain UTF-8 markdown text.\n");
    expect(isExecutablePreviewFile("README.md", mzPlainText, 0o644)).toBe(false);
    expect(isBinaryExecutableFile("README.md", mzPlainText, 0o644)).toBe(false);
    expect(isBinaryExecutableFile("dos.bin", Buffer.from([0x4d, 0x5a, 0x90, 0x00]), 0o644)).toBe(
      true,
    );
  });

  it("distinguishes a plain script from a host-executable script and macOS bundle", () => {
    const script = Buffer.from("#!/bin/sh\nexit 0\n");
    expect(executableLaunchKind("darwin", "/tmp/task.sh", script, 0o755)).toBe("direct");
    expect(executableLaunchKind("darwin", "/tmp/task.sh", script, 0o644)).toBe("ordinary");
    expect(executableLaunchKind("linux", "/tmp/Example.app", Buffer.alloc(0), 0o755, true)).toBe(
      "unsupported",
    );
    expect(executableLaunchKind("darwin", "/tmp/Example.app", Buffer.alloc(0), 0o755, true)).toBe(
      "bundle",
    );
  });

  // oxlint-disable-next-line t3code/no-global-process-runtime -- This test launches a real POSIX fixture.
  it.skipIf(NodeOS.platform() === "win32")(
    "binds a typed confirmation to one caller and one file version",
    async () => {
      const directory = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "solla-executable-test-"),
      );
      try {
        const path = NodePath.join(directory, "Example task");
        await NodeFSP.writeFile(path, "#!/bin/sh\nexit 0\n");
        await NodeFSP.chmod(path, 0o700);
        const session = createExecutableConfirmations("linux", () => 0);
        const otherSession = createExecutableConfirmations("linux", () => 0);
        const inspected = await session.inspect(path);
        if (inspected.kind !== "runnable") throw new Error("Expected a runnable file");

        await expect(
          otherSession.run(inspected.confirmationId, inspected.fileName),
        ).rejects.toThrow("expired");
        await expect(session.run(inspected.confirmationId, "Example")).rejects.toThrow(
          "match exactly",
        );
        await NodeFSP.writeFile(path, "#!/bin/sh\n# changed\nexit 0\n");
        await expect(session.run(inspected.confirmationId, inspected.fileName)).rejects.toThrow(
          "changed",
        );
        await expect(session.run(inspected.confirmationId, inspected.fileName)).rejects.toThrow(
          "expired",
        );

        const next = await session.inspect(path);
        if (next.kind !== "runnable") throw new Error("Expected a runnable file");
        await expect(session.run(next.confirmationId, next.fileName)).resolves.toBeUndefined();
        await expect(session.run(next.confirmationId, next.fileName)).rejects.toThrow("expired");
      } finally {
        await NodeFSP.rm(directory, { recursive: true });
      }
    },
  );
});
