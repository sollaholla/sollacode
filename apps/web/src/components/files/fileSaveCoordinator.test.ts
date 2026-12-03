import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";

import { FileSaveCoordinator } from "./fileSaveCoordinator";

function deferred() {
  let resolve!: (result: AtomCommandResult<void, never>) => void;
  const promise = new Promise<AtomCommandResult<void, never>>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("FileSaveCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces edits and persists only the latest contents", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const onPendingChange = vi.fn();
    const onConfirmed = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed,
    });

    coordinator.change("first");
    await vi.advanceTimersByTimeAsync(300);
    coordinator.change("latest");
    await vi.advanceTimersByTimeAsync(499);
    expect(persist).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("latest");
    expect(onConfirmed).toHaveBeenCalledWith("latest");
    expect(onPendingChange.mock.calls).toEqual([[true], [true], [false]]);
  });

  it("keeps pending state until an edit made during a write is also saved", async () => {
    vi.useFakeTimers();
    const firstWrite = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(AsyncResult.success(undefined));
    const onPendingChange = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed: vi.fn(),
    });

    coordinator.change("first");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.change("latest");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(1);

    firstWrite.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
    expect(onPendingChange.mock.calls.at(-1)).toEqual([false]);
  });

  it("saves an edit made inside the debounce window when the editor closes", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("unsaved");
    coordinator.dispose();
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("unsaved");
  });

  it("flushes an edit made while a write was in flight when the editor closes", async () => {
    vi.useFakeTimers();
    const inFlight = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("first");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.change("latest");
    coordinator.dispose();
    inFlight.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
  });

  it("does not rewrite a write that lands while the editor closes", async () => {
    vi.useFakeTimers();
    const inFlight = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("only");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.dispose();
    inFlight.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledOnce();
  });

  it("retries a failed write when the editor closes", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("write failed"))))
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("latest");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledOnce();

    coordinator.dispose();
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
  });

  it("leaves the file pending when the latest write fails", async () => {
    vi.useFakeTimers();
    const onPendingChange = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist: vi
        .fn()
        .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("write failed")))),
      onPendingChange,
      onConfirmed: vi.fn(),
    });

    coordinator.change("latest");
    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(onPendingChange).toHaveBeenCalledWith(true);
    expect(onPendingChange).not.toHaveBeenCalledWith(false);
  });

  it("ignores editor changes emitted after disposal", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const onPendingChange = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed: vi.fn(),
    });

    coordinator.dispose();
    coordinator.change("stale contents");
    await vi.runAllTimersAsync();

    expect(persist).not.toHaveBeenCalled();
    expect(onPendingChange).not.toHaveBeenCalled();
  });

  it("does not persist confirmed contents again on disposal", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("temporary edit");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.change("original contents");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(2);

    coordinator.dispose();
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("flushes pending edits immediately on flushNow and reports status transitions", async () => {
    vi.useFakeTimers();
    const statuses: string[] = [];
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<{ mtimeMs: number }, never>>>()
      .mockResolvedValue(AsyncResult.success({ mtimeMs: 1234 }));
    const onSuccess = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
      onSuccess,
      onStatusChange: (status) => statuses.push(status.kind),
    });

    coordinator.change("saved-immediately");
    expect(persist).not.toHaveBeenCalled();

    await coordinator.flushNow();
    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("saved-immediately");
    expect(onSuccess).toHaveBeenCalledWith("saved-immediately", { mtimeMs: 1234 });
    expect(statuses).toEqual(["dirty", "saving", "saved"]);
  });

  it("pauses autosave and disposal flush on conflict until reload or forceOverwrite", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    const persistForce = vi.fn().mockResolvedValue(AsyncResult.success({ mtimeMs: 9999 }));
    const onPendingChange = vi.fn();
    const statuses: string[] = [];
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      persistForce,
      onPendingChange,
      onConfirmed: vi.fn(),
      onStatusChange: (status) => statuses.push(status.kind),
      classifyFailure: () => ({
        kind: "conflict",
        diskMtimeMs: 5000,
        message: "Changed on disk",
      }),
    });

    coordinator.change("local-edit");
    await vi.advanceTimersByTimeAsync(500);
    expect(coordinator.isConflicted()).toBe(true);
    expect(statuses.at(-1)).toBe("conflict");

    // Further edits while conflicted do not autosave over disk.
    coordinator.change("local-edit-2");
    await vi.advanceTimersByTimeAsync(1000);
    expect(persist).toHaveBeenCalledTimes(1);

    // Explicit forceOverwrite bypasses conflict and saves via persistForce.
    await coordinator.forceOverwrite();
    expect(persistForce).toHaveBeenCalledOnce();
    expect(persistForce).toHaveBeenCalledWith("local-edit-2");
    expect(coordinator.isConflicted()).toBe(false);
    expect(statuses.at(-1)).toBe("saved");

    // External conflict followed by acceptExternalContents clears dirty/conflict cleanly.
    coordinator.change("unsaved");
    coordinator.markExternalConflict("Modified externally", 10_000);
    expect(coordinator.isConflicted()).toBe(true);
    coordinator.acceptExternalContents();
    expect(coordinator.isConflicted()).toBe(false);
    expect(coordinator.hasPendingEdits()).toBe(false);

    // Disposal while conflicted must NOT overwrite disk.
    coordinator.change("unsaved-2");
    coordinator.markExternalConflict("Modified externally again", 11_000);
    coordinator.dispose();
    await vi.runAllTimersAsync();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persistForce).toHaveBeenCalledTimes(1);
  });

  it("retries with an explicit contentsOverride after coordinator recreation", async () => {
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<{ mtimeMs: number }, never>>>()
      .mockResolvedValue(AsyncResult.success({ mtimeMs: 42 }));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    await coordinator.retry("recovered-optimistic-draft");
    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("recovered-optimistic-draft");
  });

  it("pauses autosave during confirmation, resumes on cancel, and ignores in-flight results on discard", async () => {
    vi.useFakeTimers();
    const inFlight = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise);
    const onSuccess = vi.fn();
    const onConfirmed = vi.fn();
    const statuses: string[] = [];
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed,
      onSuccess,
      onStatusChange: (status) => statuses.push(status.kind),
    });

    // Pause prevents background autosave while awaiting user confirmation.
    coordinator.change("draft");
    coordinator.pauseAutoSave();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(persist).not.toHaveBeenCalled();

    // Resuming restores debounced autosave and fires the write.
    coordinator.resumeAutoSave();
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledOnce();

    // Discarding while the write is in flight invalidates the stale completion.
    coordinator.discard();
    expect(statuses.at(-1)).toBe("idle");
    inFlight.resolve(AsyncResult.success(undefined));
    await Promise.resolve();
    await Promise.resolve();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toBe("idle");
  });

  it("persists subsequent edits made while a superseded write is still in flight", async () => {
    vi.useFakeTimers();
    const supersededWrite = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(supersededWrite.promise)
      .mockResolvedValueOnce(AsyncResult.success(undefined));
    const onConfirmed = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed,
    });

    coordinator.change("v1");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(1);

    // Reload from disk supersedes v1 while its write is still in flight, then user types v2.
    coordinator.acceptExternalContents();
    coordinator.change("v2");
    const flushPromise = coordinator.flushNow();

    supersededWrite.resolve(AsyncResult.success(undefined));
    await flushPromise;

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("v2");
    expect(onConfirmed).toHaveBeenCalledOnce();
    expect(onConfirmed).toHaveBeenCalledWith("v2");
  });

  it("supports disposing without flushing pending edits", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("discarded-edit");
    coordinator.dispose({ flush: false });
    await vi.runAllTimersAsync();

    expect(persist).not.toHaveBeenCalled();
  });
});
