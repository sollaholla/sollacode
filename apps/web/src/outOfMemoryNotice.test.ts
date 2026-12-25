import { describe, expect, it } from "vite-plus/test";

import { claimOutOfMemoryNotice, outOfMemoryNotice } from "./outOfMemoryNotice";

const memoryStorage = () => {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
  };
};

describe("out-of-memory notice", () => {
  it("is shown once per exit, though the server repeats it on every reconnect", () => {
    const storage = memoryStorage();
    const first = { at: "2026-01-01T00:00:00.000Z" };
    const second = { at: "2026-01-02T00:00:00.000Z" };
    expect(claimOutOfMemoryNotice(first, () => storage)).toBe(true);
    expect(claimOutOfMemoryNotice(first, () => storage)).toBe(false);
    expect(claimOutOfMemoryNotice(second, () => storage)).toBe(true);

    // A reloaded page remembers only what was stored. Another device was never told.
    claimOutOfMemoryNotice({ at: "2026-01-03T00:00:00.000Z" }, memoryStorage);
    expect(claimOutOfMemoryNotice(second, () => storage)).toBe(false);
    claimOutOfMemoryNotice({ at: "2026-01-03T00:00:00.000Z" }, memoryStorage);
    expect(claimOutOfMemoryNotice(second, memoryStorage)).toBe(true);
  });

  it("is still shown once when the browser refuses storage", () => {
    const refuse = () => {
      throw new Error("The operation is insecure.");
    };
    const exit = { at: "2026-01-04T00:00:00.000Z" };
    expect(claimOutOfMemoryNotice(exit, refuse)).toBe(true);
    expect(claimOutOfMemoryNotice(exit, refuse)).toBe(false);
  });

  it("says what happened, how much memory was left and when", () => {
    // Local time, so the text does not depend on where the test runs.
    const at = new Date(2026, 0, 5, 19, 39).toISOString();
    const { title, description } = outOfMemoryNotice(
      { at, availableMemoryBytes: 4.4 * 1024 ** 3 },
      "12-hour",
    );
    expect(title).toBe("Solla Code restarted");
    expect(description.replaceAll("\u202f", " ")).toBe(
      "Solla Code's server ran out of memory. At the last reading, Windows could give programs 4.40 GB more. It stopped at 7:39 PM, 5th January 2026, and work that was running then was interrupted.",
    );
  });
});
