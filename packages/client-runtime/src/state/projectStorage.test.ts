import type { ProjectStorageInput, ProjectStorageResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  createStorageBrowser,
  storageOptions,
  storageReceipt,
  storageSummary,
} from "./projectStorage.ts";

const old = {
  kind: "file",
  path: "old.tsbuildinfo",
  modified: 0,
  bytes: 30,
  cache: 30,
  allocated: 4096,
} as const;
const now = 86400000 * 30;
const listing = {
  kind: "listing",
  session: "scan",
  done: true,
  limited: false,
  folders: 2,
  count: 2,
  skipped: 0,
  total: 60,
  cache: 60,
  allocated: 8192,
  entries: [],
  candidates: [{ ...old, path: "recent.tsbuildinfo", modified: now }, old],
} as const;

it("ignores late replies after cancellation and releases their cursor", async () => {
  let resolve: (reply: ProjectStorageResult) => void = () => {};
  const pending = new Promise<ProjectStorageResult>((done) => {
    resolve = done;
  });
  const calls: ProjectStorageInput["request"][] = [];
  const browser = createStorageBrowser(async (request) => {
    calls.push(request);
    return request.action === "scan" ? pending : { kind: "cancelled" };
  });
  const scan = browser.browse("src");
  browser.cancel();
  resolve(listing);
  await scan;
  expect(browser.snapshot().listing).toBeUndefined();
  expect(calls.at(-1)).toEqual({ action: "cancel", session: "scan" });
});

it("preserves partial results on connection loss and prevents a dry run", async () => {
  const browser = createStorageBrowser(async (request) => {
    if (request.action === "scan") return { ...listing, done: false, candidates: [] };
    throw new Error("offline");
  });
  await browser.browse("");
  expect(browser.snapshot().notice).toBe("offline");
  expect(storageSummary(browser.snapshot().listing!)).toContain("Partial results");
  expect(browser.review()).toBeUndefined();
});

it("shows retention and exclusion reasons and invalidates confirmation when filters change", async () => {
  const calls: ProjectStorageInput["request"][] = [];
  const browser = createStorageBrowser(async (request) => {
    calls.push(request);
    if (request.action === "review")
      return { kind: "review", confirmation: "token", targets: [old], estimated: 4096 };
    if (request.action === "delete")
      return { kind: "receipt", removed: 0, failures: [old.path], reclaimed: 0 };
    return listing;
  });
  await browser.browse("");
  const protections = () =>
    storageOptions(browser.snapshot(), now).candidates.map((c) => c.protectedBy);
  expect(protections()).toEqual(["Too recent", ""]);
  browser.toggle(old.path);
  await browser.review();
  expect(browser.snapshot().review?.estimated).toBe(4096);
  browser.limits({ keep: "1", exclude: "OLD" });
  expect(protections()).toEqual(["Retained", "Excluded"]);
  expect(browser.snapshot().selected).toEqual([]);
  expect(browser.confirm()).toBeUndefined();
  browser.limits({ days: "0" });
  expect(storageOptions(browser.snapshot(), now).valid).toBe(false);
  browser.limits({ days: "7", exclude: "" });
  browser.toggle(old.path);
  await browser.review();
  await browser.confirm();
  expect(calls.find((c) => c.action === "delete")).toEqual({
    action: "delete",
    confirmation: "token",
  });
  expect(storageReceipt(browser.snapshot().receipt!)).toContain(old.path);
  expect(browser.snapshot().listing).toBeUndefined();
});
