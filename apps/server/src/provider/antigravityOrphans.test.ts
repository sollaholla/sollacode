import { describe, expect, it } from "vite-plus/test";

import {
  buildWindowsAgyProcessSnapshotCommand,
  parseOrphanedAgyPids,
  parseSollaAgyCwdPids,
  parseWindowsOrphanedSollaAgyPids,
} from "./antigravityOrphans.ts";

describe("antigravity orphan sweep", () => {
  it("picks only agy processes whose parent is gone", () => {
    const ps = [
      "  101     1 /opt/homebrew/bin/agy",
      "  102     1 agy",
      "  103   555 /opt/homebrew/bin/agy",
      "  104     1 /usr/bin/agy-helper",
      "  105     1 /Applications/Solla Code.app/Contents/MacOS/Solla Code",
      "garbage",
    ].join("\n");
    expect(parseOrphanedAgyPids(ps)).toEqual([101, 102]);
  });

  it("keeps only those working in a Solla sign-in temp folder", () => {
    const lsof = [
      "p101",
      "fcwd",
      "n/private/var/folders/hh/x/T/solla-agy-auth-sWphEZ",
      "p102",
      "fcwd",
      "n/private/var/folders/hh/x/T/solla-agy-probe-node-c9BpuW/work",
      "p106",
      "fcwd",
      "n/Users/me/projects/solla-agy-notes",
      "p107",
      "fcwd",
      "n/Users/me",
    ].join("\n");
    expect(parseSollaAgyCwdPids(lsof)).toEqual([101, 102]);
  });

  it("picks only leftover Solla agy.exe processes on Windows and ignores user-launched CLI sessions", () => {
    const sep = "\u001f";
    const cimOutput = [
      // Dead-parent Solla auth process -> always reaped.
      `201${sep}9001${sep}0${sep}agy.exe${sep}"C:\\Users\\me\\.local\\bin\\agy.exe" --log-file C:\\Users\\me\\AppData\\Local\\Temp\\solla-agy-auth-abc123\\native.log`,
      // Dead-parent Solla status probe -> reaped.
      `202${sep}9001${sep}0${sep}agy.exe${sep}agy.exe --print /usage --log-file C:\\Users\\me\\AppData\\Local\\Temp\\solla-agy-status-def456\\native.log`,
      // Live-parent Solla auth process -> ignored at startup, reaped before a new login unless excluded.
      `203${sep}4242${sep}1${sep}agy.exe${sep}agy.exe --log-file C:\\Users\\me\\AppData\\Local\\Temp\\solla-agy-auth-live789\\native.log`,
      // Live-parent Solla status probe -> never reaped while parent is alive.
      `204${sep}4242${sep}1${sep}agy.exe${sep}agy.exe --print /usage --log-file C:\\Users\\me\\AppData\\Local\\Temp\\solla-agy-status-live999\\native.log`,
      // User's own terminal agy.exe (even with dead parent) -> never touched.
      `205${sep}9002${sep}0${sep}agy.exe${sep}"C:\\Users\\me\\.local\\bin\\agy.exe"`,
      // Non-agy process -> never touched.
      `206${sep}9001${sep}0${sep}node.exe${sep}node.exe C:\\Users\\me\\AppData\\Local\\Temp\\solla-agy-auth-abc123\\native.log`,
    ].join("\r\n");

    expect(parseWindowsOrphanedSollaAgyPids(cimOutput)).toEqual([201, 202]);
    expect(
      parseWindowsOrphanedSollaAgyPids(cimOutput, { includeLiveParentAuthProcesses: true }),
    ).toEqual([201, 202, 203]);
    expect(
      parseWindowsOrphanedSollaAgyPids(cimOutput, {
        includeLiveParentAuthProcesses: true,
        excludeSubstrings: ["solla-agy-auth-live789"],
      }),
    ).toEqual([201, 202]);
    expect(buildWindowsAgyProcessSnapshotCommand()).toContain("Get-CimInstance Win32_Process");
  });
});
