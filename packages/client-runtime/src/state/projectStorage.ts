import type {
  ProjectStorageEntry,
  ProjectStorageInput,
  ProjectStorageResult,
} from "@t3tools/contracts";
import { formatByteSize } from "./projectStatistics/formatting.ts";

type Request = ProjectStorageInput["request"];
type Result<K extends ProjectStorageResult["kind"]> = Extract<ProjectStorageResult, { kind: K }>;
type State = {
  folder: string;
  offset: number;
  listing?: Result<"listing"> | undefined;
  file?: Result<"file"> | undefined;
  review?: Result<"review"> | undefined;
  receipt?: Result<"receipt"> | undefined;
  busy?: Request["action"] | undefined;
  notice?: string | undefined;
  days: string;
  keep: string;
  exclude: string;
  selected: readonly string[];
};
export const storageWarning =
  "Folder names and text previews may reveal private information, including host names and email addresses. Only continue if your screen is private.";
export const storagePageSize = 40;
export const storageLimits =
  "Choose 1–3650 days and keep 0–100 newest files. Select up to 20 files per dry run.";
export function storageSummary(list: Result<"listing">) {
  return [
    formatByteSize(list.allocated) + " on disk",
    formatByteSize(list.total) + " in files",
    formatByteSize(list.cache) + " estimated cache",
    list.count.toLocaleString() + (list.count === 1 ? " entry" : " entries"),
    list.skipped ? list.skipped + " skipped (links or inaccessible)" : "",
    list.limited
      ? "Scan limit reached. Open a smaller folder."
      : !list.done
        ? "Partial results"
        : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
export function storageDetail(item: ProjectStorageEntry) {
  return [
    item.reason,
    formatByteSize(item.bytes),
    item.kind === "folder" && item.cache ? formatByteSize(item.cache) + " cache" : "",
    item.kind === "skipped" ? "Unavailable" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
export function storageReceipt(receipt: Result<"receipt">) {
  return [
    receipt.removed + " removed",
    receipt.reclaimed === null
      ? "Free space unavailable"
      : formatByteSize(receipt.reclaimed) + " measured free-space gain",
    ...receipt.failures.map((p) => "Skipped or failed: " + p),
  ].join("\n");
}
export function storageOptions(state: State, now: number) {
  const { days, keep, exclude, listing } = state;
  const valid =
    /^\d{1,4}$/.test(days) && +days >= 1 && +days <= 3650 && /^\d{1,3}$/.test(keep) && +keep <= 100;
  const start = listing?.candidateOffset ?? 0;
  const candidates = (listing?.candidates ?? []).map((entry, index) => {
    const age = Math.floor((now - entry.modified) / 86400000);
    const protectedBy = !valid
      ? "Check limits"
      : start + index < +keep
        ? "Retained"
        : age < +days
          ? "Too recent"
          : exclude.trim() && entry.path.toLowerCase().includes(exclude.trim().toLowerCase())
            ? "Excluded"
            : "";
    return {
      entry,
      protectedBy,
      label:
        storageDetail(entry) + " · " + age + "d old" + (protectedBy ? " · " + protectedBy : ""),
    };
  });
  const total = listing?.candidateCount ?? 0;
  const emptyMessage =
    listing?.limited || listing?.candidatesLimited
      ? "Incomplete scan. Cleanup is unavailable. Open a smaller folder and try again."
      : "No eligible cache files found. Unknown files and deliverables are protected.";
  return {
    valid,
    candidates,
    emptyMessage,
    reviewLabel:
      listing?.limited || listing?.candidatesLimited
        ? "Review cache"
        : "Review cache (" + total + ")",
    range:
      total > storagePageSize ? start + 1 + "–" + (start + candidates.length) + " of " + total : "",
    previous: start > 0 ? Math.max(0, start - storagePageSize) : null,
    next: start + storagePageSize < total ? start + storagePageSize : null,
  };
}

export function createStorageBrowser(send: (request: Request) => Promise<ProjectStorageResult>) {
  const initial: State = { folder: "", offset: 0, days: "7", keep: "0", exclude: "", selected: [] };
  let state = initial;
  const listeners = new Set<() => void>();
  let generation = 0;
  function update(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  function release(session?: string) {
    if (session) void send({ action: "cancel", session }).catch(() => undefined);
  }
  function close() {
    generation++;
    release(state.listing?.session);
    state = initial;
    update({});
  }
  async function run(request: Request) {
    if (state.busy) return;
    const id = ++generation;
    if (request.action === "scan") {
      release(state.listing?.session);
      update({
        folder: request.path,
        offset: 0,
        listing: undefined,
        file: undefined,
        receipt: undefined,
        selected: [],
      });
    }
    update({ busy: request.action, notice: undefined, review: undefined });
    try {
      let result = await send(request);
      while (true) {
        if (generation !== id) {
          if (result.kind === "listing") release(result.session);
          return;
        }
        if (result.kind === "listing") {
          update({
            listing: result,
            offset: request.action === "page" ? request.offset : 0,
            file: undefined,
          });
          if (result.done) break;
          result = await send({ action: "page", session: result.session, offset: 0 });
          continue;
        }
        if (result.kind === "file") update({ file: result });
        if (result.kind === "blocked") {
          const blocked = new Set(result.failures.map((f) => f.path));
          update({
            selected: state.selected.filter((path) => !blocked.has(path)),
            notice: [
              "Dry run stopped. Deselected these files:",
              ...result.failures.map((f) => f.path + " · " + f.reason),
            ].join("\n"),
          });
        }
        if (result.kind === "review") update({ review: result });
        if (result.kind === "receipt") {
          release(state.listing?.session);
          update({ receipt: result, listing: undefined, file: undefined, selected: [] });
        }
        break;
      }
    } catch (error) {
      if (id === generation)
        update({
          notice:
            error instanceof Error
              ? error.message
              : "Storage unavailable. Check the connection and server version.",
        });
    } finally {
      if (id === generation) update({ busy: undefined });
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
    close,
    browse: (path: string) => run({ action: "scan", path }),
    page: (offset: number) =>
      state.listing &&
      run({
        action: "page",
        session: state.listing.session,
        offset,
        candidateOffset: state.listing.candidateOffset,
      }),
    candidatePage: (candidateOffset: number) =>
      state.listing &&
      run({
        action: "page",
        session: state.listing.session,
        offset: state.offset,
        candidateOffset,
      }),
    inspect: (path: string) => run({ action: "inspect", path }),
    dismiss: () => update({ file: undefined, review: undefined }),
    cancel() {
      if (state.busy !== "scan") return;
      generation++;
      release(state.listing?.session);
      update({ busy: undefined, notice: "Scan cancelled. Refresh to start again." });
    },
    limits(patch: Partial<Pick<State, "days" | "keep" | "exclude">>) {
      if (!state.busy) update({ ...patch, selected: [], review: undefined, notice: undefined });
    },
    toggle(path: string) {
      if (state.busy) return;
      const selected = state.selected.includes(path)
        ? state.selected.filter((p) => p !== path)
        : [...state.selected, path];
      if (selected.length <= 20) update({ selected, review: undefined, notice: undefined });
    },
    review() {
      if (state.listing?.done && state.selected.length)
        return run({
          action: "review",
          session: state.listing.session,
          paths: state.selected,
          days: +state.days,
          keep: +state.keep,
        });
    },
    confirm() {
      if (state.review) return run({ action: "delete", confirmation: state.review.confirmation });
    },
  };
}
