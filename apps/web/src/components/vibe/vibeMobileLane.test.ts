import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MOBILE_COLUMN_MAX_BOARDS,
  MOBILE_COLUMN_STORAGE_KEY,
  readRememberedMobileColumn,
  writeRememberedMobileColumn,
} from "./vibeMobileLane";

const env = "env-1" as EnvironmentId;
const project = (index: number) => `proj-${index}` as ProjectId;

describe("vibeMobileLane", () => {
  const store = new Map<string, string>();
  const getItem = vi.fn((key: string) => store.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => void store.set(key, value));

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("window", { localStorage: { getItem, setItem } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("forgets the least recently chosen board once the limit is reached", () => {
    for (let index = 0; index < MOBILE_COLUMN_MAX_BOARDS; index += 1) {
      writeRememberedMobileColumn(env, project(index), "in-review");
    }
    writeRememberedMobileColumn(env, project(0), "done");
    writeRememberedMobileColumn(env, project(MOBILE_COLUMN_MAX_BOARDS), "in-progress");

    expect(Object.keys(JSON.parse(store.get(MOBILE_COLUMN_STORAGE_KEY)!))).toHaveLength(
      MOBILE_COLUMN_MAX_BOARDS,
    );
    expect(readRememberedMobileColumn(env, project(0))).toBe("done");
    expect(readRememberedMobileColumn(env, project(1))).toBe("queue");
    expect(readRememberedMobileColumn(env, project(MOBILE_COLUMN_MAX_BOARDS))).toBe("in-progress");
  });

  it("keeps working when storage refuses to read or write", () => {
    getItem.mockImplementationOnce(() => {
      throw new Error("blocked");
    });
    expect(readRememberedMobileColumn(env, project(1))).toBe("queue");
    setItem.mockImplementationOnce(() => {
      throw new Error("quota");
    });
    expect(() => writeRememberedMobileColumn(env, project(1), "done")).not.toThrow();
  });
});
