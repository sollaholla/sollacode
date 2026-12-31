import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createSafeLocalStorage } from "./storage";

function denyAccess(): never {
  throw new DOMException("Storage access denied.", "SecurityError");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createSafeLocalStorage", () => {
  it.each([
    ["no window", undefined],
    [
      "a blocked localStorage getter",
      Object.defineProperty({}, "localStorage", { get: denyAccess }),
    ],
    [
      "an inaccessible method",
      { localStorage: Object.defineProperty({}, "getItem", { get: denyAccess }) },
    ],
    ["incomplete storage", { localStorage: {} }],
  ] as const)("uses private memory with %s", (_, browser) => {
    vi.stubGlobal("window", browser);
    const storage = createSafeLocalStorage();
    storage.setItem("panel", "plan");
    expect(storage.getItem("panel")).toBe("plan");
    expect(createSafeLocalStorage().getItem("panel")).toBeNull();
    storage.removeItem("panel");
    expect(storage.getItem("panel")).toBeNull();
  });

  it("treats denied reads as missing and tolerates denied writes and removals", () => {
    const localStorage = { getItem: denyAccess, setItem: denyAccess, removeItem: denyAccess };
    vi.stubGlobal("window", { localStorage });
    const storage = createSafeLocalStorage();
    expect(storage.getItem("panel")).toBeNull();
    storage.setItem("panel", "plan");
    storage.removeItem("panel");
  });

  it("preserves the last save and other keys on quota failure, then saves the next edit", () => {
    const localStorage = {
      values: new Map([["theme", "dark"]]),
      full: false,
      getItem(key: string) {
        return this.values.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (this.full) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        this.values.set(key, value);
      },
      removeItem(key: string) {
        this.values.delete(key);
      },
    };
    vi.stubGlobal("window", { localStorage });
    const storage = createSafeLocalStorage();
    storage.setItem("panel", "plan");
    localStorage.full = true;
    storage.setItem("panel", "files");
    expect(storage.getItem("panel")).toBe("plan");
    expect(localStorage.getItem("theme")).toBe("dark");

    localStorage.full = false;
    storage.setItem("panel", "diff");
    expect(localStorage.getItem("panel")).toBe("diff");
    storage.removeItem("panel");
    expect(localStorage.getItem("panel")).toBeNull();
    expect(localStorage.getItem("theme")).toBe("dark");
  });
});
