import { describe, expect, it } from "vite-plus/test";

import { parseOrphanedAgyPids, parseSollaAgyCwdPids } from "./antigravityOrphans.ts";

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
});
