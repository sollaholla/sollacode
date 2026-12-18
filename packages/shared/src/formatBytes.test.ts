import { describe, expect, it } from "vite-plus/test";

import { formatBytes } from "./formatBytes.ts";

describe("formatBytes", () => {
  it("clamps non-finite and non-positive values to 0 B", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-512)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
  });

  it("formats sub-kilobyte counts as rounded bytes", () => {
    expect(formatBytes(1)).toBe("1 B");
    expect(formatBytes(512.4)).toBe("512 B");
    expect(formatBytes(1023)).toBe("1023 B");
  });

  it("formats KB, MB, GB, and TB counts with adaptive precision", () => {
    expect(formatBytes(1024)).toBe("1.00 KB");
    expect(formatBytes(15 * 1024)).toBe("15.0 KB");
    expect(formatBytes(512 * 1024)).toBe("512 KB");
    expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.50 MB");
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
    expect(formatBytes(3 * 1024 * 1024 * 1024 * 1024)).toBe("3.00 TB");
  });
});
