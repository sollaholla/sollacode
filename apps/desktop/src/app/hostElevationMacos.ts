// @effect-diagnostics nodeBuiltinImport:off - Interacts with macOS OS helpers (osascript, security PTY, screencapture).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH } from "@t3tools/contracts";
import type {
  DesktopHostElevationApplyResult,
  DesktopHostElevationDetectedPrompt,
} from "@t3tools/contracts";

import { runCommandWithTimeout } from "./hostElevationProcess.ts";

/**
 * Distinguishes login keychain, authentication, and system permission windows
 * without requesting any additional macOS privacy permissions.
 */
export const MACOS_AUTH_WINDOW_PROBE_SCRIPT = String.raw`
ObjC.import("CoreGraphics");
ObjC.import("Foundation");

function loginKeychainLocked() {
  try {
    ObjC.import("Security");
    var keychain = Ref();
    var status = Ref();
    var path = ObjC.unwrap($.NSHomeDirectory()) + "/Library/Keychains/login.keychain-db";
    if ($.SecKeychainOpen(path, keychain) !== 0) return null;
    if ($.SecKeychainGetStatus(keychain[0], status) !== 0) return null;
    return (status[0] & 1) === 0; // kSecUnlockStateStatus
  } catch (_) {
    return null;
  }
}

var raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
var windows = ObjC.castRefToObject(raw);
var found = null;
if (windows) {
  var count = windows.count;
  for (var i = 0; i < count; i += 1) {
    var entry = windows.objectAtIndex(i);
    var ownerObj = entry.objectForKey("kCGWindowOwnerName");
    var owner = ownerObj ? String(ObjC.unwrap(ownerObj)) : "";
    if (owner !== "SecurityAgent" && owner !== "coreautha" && owner !== "UserNotificationCenter") {
      continue;
    }
    var layerObj = entry.objectForKey("kCGWindowLayer");
    var layer = layerObj ? Number(ObjC.unwrap(layerObj)) : 0;
    var bounds = entry.objectForKey("kCGWindowBounds");
    var width = bounds ? Number(ObjC.unwrap(bounds.objectForKey("Width"))) : 0;
    var height = bounds ? Number(ObjC.unwrap(bounds.objectForKey("Height"))) : 0;
    if (width < 120 || height < 80) continue;
    var titleObj = entry.objectForKey("kCGWindowName");
    var windowIdObj = entry.objectForKey("kCGWindowNumber");
    var pidObj = entry.objectForKey("kCGWindowOwnerPID");
    found = {
      owner: owner,
      title: titleObj ? String(ObjC.unwrap(titleObj)) : "",
      windowNumber: windowIdObj ? Number(ObjC.unwrap(windowIdObj)) : 0,
      pid: pidObj ? Number(ObjC.unwrap(pidObj)) : 0,
      layer: layer,
      loginKeychainLocked: owner === "SecurityAgent" ? loginKeychainLocked() : null
    };
    break;
  }
}
JSON.stringify(found);
`;

export interface MacosDetectedAuthWindow {
  readonly owner: string;
  readonly title: string;
  readonly windowNumber: number;
  /** The process drawing the dialog, for pressing its buttons. */
  readonly pid?: number;
  readonly layer?: number;
  readonly loginKeychainLocked?: boolean;
}

export function buildMacosDetectedPrompt(
  window: MacosDetectedAuthWindow,
): DesktopHostElevationDetectedPrompt {
  const detailTitle = window.title.trim();
  const promptId = `macos-auth-${window.owner.toLowerCase()}-${window.windowNumber}`;
  if (window.owner === "UserNotificationCenter") {
    return {
      promptId,
      kind: "macos-os-auth",
      inputMode: "local-only",
      macosPrivacyPrompt: true,
      title: detailTitle || "macOS permission request",
      message:
        "Check the system dialog on the Mac. For a Files and Folders request, choose Allow or Don’t Allow there.",
    };
  }
  if (
    window.owner === "SecurityAgent" &&
    (window.loginKeychainLocked === true ||
      /\b(?:keychain|codesign|productsign)\b/i.test(detailTitle))
  ) {
    return {
      promptId,
      kind: "macos-keychain",
      inputMode: "local-only",
      title: "macOS login keychain",
      message:
        "A signing or keychain prompt is open on the Mac. Unlock the login keychain if it is locked, or answer the system dialog on the Mac.",
      ...(detailTitle ? { appName: detailTitle } : {}),
      canUnlockKeychainFallback: true,
    };
  }
  return {
    promptId,
    kind: "macos-os-auth",
    inputMode: "local-only",
    title: detailTitle || "macOS authentication request",
    message: "macOS is asking for authentication. Answer the system dialog on the Mac.",
    appName: detailTitle || window.owner,
  };
}

export function parseMacosAuthWindowProbeOutput(stdout: string): MacosDetectedAuthWindow | null {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<MacosDetectedAuthWindow> | null;
    if (
      !parsed ||
      (parsed.owner !== "SecurityAgent" &&
        parsed.owner !== "coreautha" &&
        parsed.owner !== "UserNotificationCenter") ||
      typeof parsed.windowNumber !== "number" ||
      !Number.isSafeInteger(parsed.windowNumber) ||
      parsed.windowNumber <= 0
    ) {
      return null;
    }
    return {
      owner: parsed.owner,
      title: typeof parsed.title === "string" ? parsed.title : "",
      windowNumber: parsed.windowNumber,
      ...(typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
        ? { pid: parsed.pid }
        : {}),
      ...(typeof parsed.layer === "number" ? { layer: parsed.layer } : {}),
      ...(typeof parsed.loginKeychainLocked === "boolean"
        ? { loginKeychainLocked: parsed.loginKeychainLocked }
        : {}),
    };
  } catch {
    return null;
  }
}

export function defaultMacosLoginKeychainPath(homeDir = NodeOS.homedir()): string {
  return NodePath.join(homeDir, "Library", "Keychains", "login.keychain-db");
}

/**
 * Unlocks the macOS login keychain without ever placing the password in argv
 * (which would expose it in `ps`). Uses Python's `pty` stdlib module to feed
 * the password directly to `/usr/bin/security unlock-keychain`'s TTY prompt.
 */
export async function unlockMacosLoginKeychain(
  password: string,
  keychainPath = defaultMacosLoginKeychainPath(),
): Promise<DesktopHostElevationApplyResult> {
  if (!password) {
    return { applied: false, detail: "A password is required to unlock the login keychain." };
  }
  const pythonScript = [
    "import os, pty, select, subprocess, sys, time",
    "pw = sys.stdin.read()",
    "keychain = sys.argv[1]",
    "master, slave = pty.openpty()",
    "proc = subprocess.Popen(['/usr/bin/security', 'unlock-keychain', keychain], stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
    "os.close(slave)",
    "sent = False",
    "deadline = time.time() + 8.0",
    "while time.time() < deadline:",
    "    if proc.poll() is not None:",
    "        break",
    "    r, _, _ = select.select([master], [], [], 0.2)",
    "    if r:",
    "        try:",
    "            chunk = os.read(master, 4096)",
    "        except OSError:",
    "            break",
    "        if not sent and b'password' in chunk.lower():",
    "            os.write(master, (pw + '\\n').encode('utf-8'))",
    "            sent = True",
    "    elif not sent:",
    "        os.write(master, (pw + '\\n').encode('utf-8'))",
    "        sent = True",
    "os.close(master)",
    "code = proc.wait(timeout=5)",
    "sys.exit(code)",
  ].join("\n");

  const result = await runCommandWithTimeout(
    "/usr/bin/python3",
    ["-c", pythonScript, keychainPath],
    {
      stdin: password,
      timeoutMs: 12_000,
    },
  );
  if (result.exitCode === 0) {
    return { applied: true, detail: "macOS login keychain unlocked." };
  }
  return {
    applied: false,
    detail:
      "Could not unlock the macOS login keychain. Check your Mac login password and try again.",
  };
}

export async function probeMacosAuthWindow(): Promise<MacosDetectedAuthWindow | null> {
  const result = await runCommandWithTimeout(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", MACOS_AUTH_WINDOW_PROBE_SCRIPT],
    { timeoutMs: 2_000 },
  );
  if (result.exitCode !== 0) throw new Error("Could not check macOS approval windows.");
  return parseMacosAuthWindowProbeOutput(result.stdout);
}

/**
 * Lists the titled buttons of a native dialog (for example "Don’t Allow" and
 * "Allow" on a macOS Privacy prompt) through the Accessibility API, in the
 * dialog's own order. The pid comes from the window probe, passed as argv.
 */
export const MACOS_DIALOG_BUTTONS_SCRIPT = String.raw`
ObjC.import("ApplicationServices");
function attr(element, name) {
  var ref = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), ref) === 0 ? ref[0] : null;
}
function text(value) {
  if (!value) return "";
  try { return String(ObjC.unwrap(ObjC.castRefToObject(value))); } catch (_) { return ""; }
}
function run(argv) {
  var windows = attr($.AXUIElementCreateApplication(Number(argv[0])), "AXWindows");
  var list = windows ? ObjC.castRefToObject(windows) : null;
  for (var i = 0; list && i < list.count; i += 1) {
    var children = attr(list.objectAtIndex(i), "AXChildren");
    var kids = children ? ObjC.castRefToObject(children) : null;
    var titles = [];
    for (var j = 0; kids && j < kids.count; j += 1) {
      var child = kids.objectAtIndex(j);
      if (text(attr(child, "AXRole")) !== "AXButton") continue;
      var title = text(attr(child, "AXTitle")).trim();
      if (title) titles.push(title);
    }
    if (titles.length > 0) return JSON.stringify(titles);
  }
  return "[]";
}
`;

/** Presses the dialog button with exactly this title (argv: pid, title). */
export const MACOS_PRESS_DIALOG_BUTTON_SCRIPT = String.raw`
ObjC.import("ApplicationServices");
function attr(element, name) {
  var ref = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), ref) === 0 ? ref[0] : null;
}
function text(value) {
  if (!value) return "";
  try { return String(ObjC.unwrap(ObjC.castRefToObject(value))); } catch (_) { return ""; }
}
function run(argv) {
  var wanted = String(argv[1]);
  var windows = attr($.AXUIElementCreateApplication(Number(argv[0])), "AXWindows");
  var list = windows ? ObjC.castRefToObject(windows) : null;
  for (var i = 0; list && i < list.count; i += 1) {
    var children = attr(list.objectAtIndex(i), "AXChildren");
    var kids = children ? ObjC.castRefToObject(children) : null;
    for (var j = 0; kids && j < kids.count; j += 1) {
      var child = kids.objectAtIndex(j);
      if (text(attr(child, "AXRole")) !== "AXButton") continue;
      if (text(attr(child, "AXTitle")).trim() !== wanted) continue;
      return $.AXUIElementPerformAction(child, $("AXPress")) === 0 ? "pressed" : "refused";
    }
  }
  return "missing";
}
`;

const MAX_NATIVE_CHOICE_LENGTH = 64;
const MAX_NATIVE_CHOICES = 4;
/** Raw bytes that still fit the prompt image limit once base64-encoded. */
const MAX_DIALOG_CAPTURE_BYTES = Math.floor((HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH * 3) / 4);

/** Accepts only the shape the buttons script prints; anything else means no buttons. */
export function parseMacosDialogButtonsOutput(stdout: string): ReadonlyArray<string> {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) return [];
    const titles = parsed
      .filter((title): title is string => typeof title === "string")
      .map((title) => title.trim())
      .filter((title) => title.length > 0 && title.length <= MAX_NATIVE_CHOICE_LENGTH);
    return [...new Set(titles)].slice(0, MAX_NATIVE_CHOICES);
  } catch {
    return [];
  }
}

export interface MacosDialogControl {
  readonly readButtons: (pid: number) => Promise<ReadonlyArray<string>>;
  readonly pressButton: (pid: number, title: string) => Promise<boolean>;
  readonly capture: (
    windowNumber: number,
  ) => Promise<{ readonly base64: string; readonly mimeType: "image/png" } | null>;
}

export const macosDialogControl: MacosDialogControl = {
  readButtons: async (pid) => {
    const result = await runCommandWithTimeout(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MACOS_DIALOG_BUTTONS_SCRIPT, String(pid)],
      { timeoutMs: 3_000 },
    );
    return result.exitCode === 0 ? parseMacosDialogButtonsOutput(result.stdout) : [];
  },
  pressButton: async (pid, title) => {
    const result = await runCommandWithTimeout(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MACOS_PRESS_DIALOG_BUTTON_SCRIPT, String(pid), title],
      { timeoutMs: 3_000 },
    );
    return result.exitCode === 0 && result.stdout.trim() === "pressed";
  },
  capture: async (windowNumber) => {
    const directory = await NodeFS.promises.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "solla-dialog-"),
    );
    const file = NodePath.join(directory, "dialog.png");
    try {
      const result = await runCommandWithTimeout(
        "/usr/sbin/screencapture",
        ["-x", "-o", "-t", "png", "-l", String(windowNumber), file],
        { timeoutMs: 3_000 },
      );
      if (result.exitCode !== 0) return null;
      const stat = await NodeFS.promises.stat(file);
      if (stat.size === 0 || stat.size > MAX_DIALOG_CAPTURE_BYTES) return null;
      const bytes = await NodeFS.promises.readFile(file);
      return { base64: bytes.toString("base64"), mimeType: "image/png" };
    } catch {
      return null;
    } finally {
      await NodeFS.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  },
};
