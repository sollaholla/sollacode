// @effect-diagnostics nodeBuiltinImport:off - File inspection and host process launch.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ExecutableInspection } from "@t3tools/contracts";
import {
  EXECUTABLE_HEADER_SNIFF_BYTES,
  hasExecutableFileName,
  isUncPath,
} from "@t3tools/shared/fileView";

import { scrubServerProcessEnv } from "./scrubServerEnv.ts";

export const EXECUTABLE_HEADER_BYTES = EXECUTABLE_HEADER_SNIFF_BYTES;
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const MACH_O_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe]);

function executableFormat(fileName: string, bytes: Uint8Array, mode: number) {
  const extension = NodePath.extname(fileName).toLowerCase();
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) {
    if (bytes.length >= 64) {
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const offset = header.getUint32(60, true);
      if (offset >= 64 && offset <= bytes.length - 24 && header.getUint32(offset) === 0x50450000) {
        const flags = header.getUint16(offset + 22, true);
        if ((flags & 0x2002) === 0x0002 && (extension === ".exe" || extension === ".com")) {
          return "windows";
        }
        return "unsupported";
      }
    }
    // Only treat non-PE `MZ` files as DOS/Windows binaries when they contain
    // binary NUL bytes or carry an executable extension; plain UTF-8 text
    // files starting with ASCII "MZ" remain ordinary text.
    if (bytes.includes(0) || hasExecutableFileName(fileName)) {
      return "unsupported";
    }
  }
  if (bytes.length >= 8) {
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = header.getUint32(0);
    if (magic === 0x7f454c46) return "linux";
    if (MACH_O_MAGICS.has(magic)) return "macos";
    if ((magic === 0xcafebabe || magic === 0xcafebabf) && (mode & 0o111) !== 0) {
      // Java class files share the fat Mach-O magic. Their version field is
      // not a plausible architecture count.
      const architectureCount = header.getUint32(4);
      if (architectureCount > 0 && architectureCount <= 32) return "macos";
    }
  }
  if ((extension === ".bat" || extension === ".cmd") && bytes.length > 0) return "batch";
  if (hasExecutableFileName(fileName)) return "unsupported";
  if ((mode & 0o111) !== 0 && bytes[0] === 0x23 && bytes[1] === 0x21) return "script";
  return "ordinary";
}

export function isExecutablePreviewFile(fileName: string, head: Uint8Array, mode: number) {
  return executableFormat(fileName, head, mode) !== "ordinary";
}

/**
 * Returns true only for native binary executables (PE/ELF/Mach-O or binary
 * executable extensions like `.exe`/`.com`/`.app`), allowing plain UTF-8 source
 * scripts (`#!/bin/sh`, `.bat`, `.cmd`) to be read and edited as text inside
 * the workspace editor.
 */
export function isBinaryExecutableFile(fileName: string, head: Uint8Array, mode: number): boolean {
  const extension = NodePath.extname(fileName).toLowerCase();
  if ((extension === ".bat" || extension === ".cmd") && head.length === 0) {
    return false;
  }
  const format = executableFormat(fileName, head, mode);
  return format !== "ordinary" && format !== "script" && format !== "batch";
}

export function executableLaunchKind(
  platform: NodeJS.Platform,
  path: string,
  head: Uint8Array,
  mode: number,
  isDirectory = false,
): "ordinary" | "unsupported" | "direct" | "bundle" | "windows" {
  const extension = NodePath.extname(path).toLowerCase();
  if (isDirectory) {
    if (extension !== ".app") return "ordinary";
    return platform === "darwin" ? "bundle" : "unsupported";
  }
  const format = executableFormat(path, head, mode);
  if (format === "ordinary") return "ordinary";
  if (platform === "win32") {
    // Windows dispatches batch files through cmd.exe. Keep its expansion
    // syntax out of the filename even after canonicalization.
    if (format === "windows" || (format === "batch" && !/[%!^&|<>]/u.test(path))) return "windows";
  }
  if ((mode & 0o111) !== 0) {
    if (platform === "darwin" && (format === "macos" || format === "script")) return "direct";
    if (platform === "linux" && (format === "linux" || format === "script")) return "direct";
  }
  return "unsupported";
}

async function inspectHostFile(requestedPath: string, platform: NodeJS.Platform) {
  if (isUncPath(requestedPath)) return null;
  const canonicalPath = await NodeFSP.realpath(requestedPath);
  if (isUncPath(canonicalPath)) return null;
  if (platform === "win32" && !/^[a-z]:[\\/][^:]*$/iu.test(canonicalPath)) return null;
  let info = await NodeFSP.stat(canonicalPath);
  let head = new Uint8Array(0);
  if (info.isFile()) {
    const handle = await NodeFSP.open(
      canonicalPath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
    );
    try {
      info = await handle.stat();
      if (!info.isFile()) return null;
      const buffer = new Uint8Array(EXECUTABLE_HEADER_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      head = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } else if (!info.isDirectory()) {
    return null;
  }
  const kind = executableLaunchKind(platform, canonicalPath, head, info.mode, info.isDirectory());
  if (kind === "bundle")
    await NodeFSP.access(NodePath.join(canonicalPath, "Contents", "Info.plist"));
  if (kind === "direct") await NodeFSP.access(canonicalPath, NodeFS.constants.X_OK);
  return {
    kind,
    canonicalPath,
    identity: [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join(":"),
  };
}

async function spawnExecutable(path: string, kind: "direct" | "bundle" | "windows") {
  const cwd = NodePath.dirname(path);
  const env = scrubServerProcessEnv(process.env);
  const options = { cwd, env, stdio: "ignore", shell: false } as const;
  if (kind === "windows") {
    // Use the Windows shell's normal launch verb so installers can show UAC.
    // The path is data in an environment variable, never part of the script.
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const powershell = NodePath.win32.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const child = NodeChildProcess.spawn(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:SOLLA_EXECUTABLE_PATH -WorkingDirectory $env:SOLLA_EXECUTABLE_CWD",
      ],
      {
        ...options,
        windowsHide: true,
        env: { ...env, SOLLA_EXECUTABLE_PATH: path, SOLLA_EXECUTABLE_CWD: cwd },
      },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error("Windows did not launch the file. Check the host for an approval prompt."),
          );
      });
    });
    return;
  }
  const child =
    kind === "bundle"
      ? NodeChildProcess.spawn("/usr/bin/open", [path], options)
      : NodeChildProcess.spawn(path, [], { ...options, detached: true });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    if (kind === "bundle") {
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error("macOS could not open the application."));
      });
    } else {
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    }
  });
}

/** One bounded confirmation per click, scoped to the caller's RPC connection. */
export function createExecutableConfirmations(platform: NodeJS.Platform, now: () => number) {
  const pending = new Map<
    string,
    {
      file: NonNullable<Awaited<ReturnType<typeof inspectHostFile>>>;
      fileName: string;
      expiresAt: number;
    }
  >();
  return {
    async inspect(path: string): Promise<ExecutableInspection> {
      const fileName = /^[a-z]:[\\/]/iu.test(path)
        ? NodePath.win32.basename(path)
        : NodePath.basename(path);
      const likelyExecutable = hasExecutableFileName(fileName);
      const unavailable = { kind: "unavailable", fileName } as const;
      const ordinary = { kind: "ordinary" } as const;
      if (
        !NodePath.isAbsolute(path) ||
        path.includes("\0") ||
        (platform === "win32" && !/^[a-z]:[\\/][^:]*$/iu.test(path))
      ) {
        return likelyExecutable ? unavailable : ordinary;
      }
      const file = await inspectHostFile(path, platform).catch(() => null);
      if (!file) return likelyExecutable ? unavailable : ordinary;
      if (file.kind === "ordinary") return likelyExecutable ? unavailable : ordinary;
      if (file.kind === "unsupported") return unavailable;
      const oldest = pending.keys().next().value;
      if (pending.size >= 16 && oldest !== undefined) pending.delete(oldest);
      const confirmationId = NodeCrypto.randomUUID();
      pending.set(confirmationId, { file, fileName, expiresAt: now() + CONFIRMATION_TTL_MS });
      return { kind: "runnable", fileName, confirmationId };
    },
    async run(confirmationId: string, fileName: string): Promise<void> {
      const confirmed = pending.get(confirmationId);
      if (!confirmed || confirmed.expiresAt <= now()) {
        throw new Error("This confirmation expired. Tap the file again.");
      }
      if (fileName !== confirmed.fileName)
        throw new Error("The executable name must match exactly.");
      pending.delete(confirmationId);
      const file = await inspectHostFile(confirmed.file.canonicalPath, platform).catch(() => null);
      if (
        !file ||
        file.kind === "unsupported" ||
        file.kind === "ordinary" ||
        file.kind !== confirmed.file.kind ||
        file.canonicalPath !== confirmed.file.canonicalPath ||
        file.identity !== confirmed.file.identity
      ) {
        throw new Error("The executable changed. Tap the file again to review it.");
      }
      await spawnExecutable(file.canonicalPath, file.kind);
    },
  };
}
