import { describe, expect, it } from "vite-plus/test";

import { describeOutOfMemoryExit, isOutOfMemoryExitCode } from "./serverExit.ts";

describe("server exit", () => {
  it("recognises only the Windows out-of-memory code", () => {
    expect(isOutOfMemoryExitCode(3_758_096_392)).toBe(true);
    // An ordinary failure, a kill, an access violation, a neighbouring code and no code at all.
    for (const code of [0, 1, 137, 3_221_225_477, 3_758_096_391, null])
      expect(isOutOfMemoryExitCode(code)).toBe(false);
  });

  it("adds the last reading only when there is one", () => {
    const at = "2026-01-01T00:00:00.000Z";
    expect(describeOutOfMemoryExit({ at })).toBe("Solla Code's server ran out of memory.");
    expect(describeOutOfMemoryExit({ at, availableMemoryBytes: 4.4 * 1024 ** 3 })).toBe(
      "Solla Code's server ran out of memory. At the last reading, Windows could give programs 4.40 GB more.",
    );
  });
});
