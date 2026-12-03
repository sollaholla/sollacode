import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

export type FileSaveStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "dirty" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved" }
  | { readonly kind: "conflict"; readonly diskMtimeMs?: number; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export type FileSaveFailureClassification =
  | { readonly kind: "conflict"; readonly diskMtimeMs?: number; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export interface FileSaveCoordinatorOptions<A, E> {
  readonly debounceMs: number;
  readonly persist: (contents: string) => Promise<AtomCommandResult<A, E>>;
  readonly persistForce?: (contents: string) => Promise<AtomCommandResult<A, E>>;
  readonly onPendingChange: (pending: boolean) => void;
  readonly onConfirmed: (contents: string) => void;
  readonly onSuccess?: (contents: string, value: A) => void;
  readonly onStatusChange?: (status: FileSaveStatus) => void;
  readonly classifyFailure?: (
    result: Extract<AtomCommandResult<A, E>, { _tag: "Failure" }>,
  ) => FileSaveFailureClassification;
}

export class FileSaveCoordinator<A = unknown, E = unknown> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestContents = "";
  private latestRevision = 0;
  private confirmedRevision = 0;
  private lastChangeAt = 0;
  private saving = false;
  private conflicted = false;
  private disposed = false;
  private generation = 0;
  private status: FileSaveStatus = { kind: "idle" };
  private activePersist: Promise<boolean> | null = null;

  constructor(private readonly options: FileSaveCoordinatorOptions<A, E>) {}

  getStatus(): FileSaveStatus {
    return this.status;
  }

  hasPendingEdits(): boolean {
    return this.saving || this.latestRevision > this.confirmedRevision;
  }

  isConflicted(): boolean {
    return this.conflicted;
  }

  change(contents: string): void {
    if (this.disposed) return;
    this.latestContents = contents;
    this.latestRevision += 1;
    this.lastChangeAt = Date.now();
    this.options.onPendingChange(true);
    if (this.conflicted) {
      return;
    }
    this.setStatus({ kind: "dirty" });
    this.schedule(this.options.debounceMs);
  }

  async flushNow(): Promise<void> {
    if (this.disposed || this.conflicted) return;
    this.clearTimer();
    while (!this.disposed && !this.conflicted) {
      if (this.activePersist) {
        const ok = await this.activePersist;
        if (!ok) return;
        continue;
      }
      if (this.latestRevision === this.confirmedRevision) {
        return;
      }
      const ok = await this.persistLatest(false);
      if (!ok) return;
    }
  }

  async retry(contentsOverride?: string): Promise<void> {
    if (this.disposed || this.conflicted) return;
    if (contentsOverride !== undefined && this.latestRevision === this.confirmedRevision) {
      this.latestContents = contentsOverride;
      this.latestRevision += 1;
      this.lastChangeAt = Date.now();
      this.options.onPendingChange(true);
    }
    await this.flushNow();
  }

  async forceOverwrite(contentsOverride?: string): Promise<void> {
    if (this.disposed) return;
    this.clearTimer();
    this.conflicted = false;
    if (contentsOverride !== undefined) {
      this.latestContents = contentsOverride;
      this.latestRevision += 1;
      this.lastChangeAt = Date.now();
      this.options.onPendingChange(true);
    }
    if (this.activePersist) {
      await this.activePersist;
    }
    if (this.disposed) return;
    if (this.latestRevision === this.confirmedRevision) {
      this.latestRevision += 1;
    }
    await this.persistLatest(true);
  }

  markExternalConflict(message: string, diskMtimeMs?: number): void {
    if (this.disposed) return;
    this.conflicted = true;
    this.clearTimer();
    this.options.onPendingChange(true);
    this.setStatus({
      kind: "conflict",
      ...(diskMtimeMs !== undefined ? { diskMtimeMs } : {}),
      message,
    });
  }

  pauseAutoSave(): void {
    this.clearTimer();
  }

  resumeAutoSave(): void {
    if (
      this.disposed ||
      this.conflicted ||
      this.saving ||
      this.timer !== null ||
      this.latestRevision === this.confirmedRevision
    ) {
      return;
    }
    this.schedule(this.options.debounceMs);
  }

  acceptExternalContents(): void {
    this.generation += 1;
    this.clearTimer();
    this.conflicted = false;
    this.confirmedRevision = this.latestRevision;
    this.options.onPendingChange(false);
    this.setStatus({ kind: "idle" });
  }

  /** Discard unsaved edits and ignore any in-flight persist resolution. */
  discard(): void {
    this.acceptExternalContents();
  }

  dispose(options?: { readonly flush?: boolean }): void {
    this.disposed = true;
    this.clearTimer();
    if (options?.flush === false) {
      this.generation += 1;
      this.conflicted = false;
      this.confirmedRevision = this.latestRevision;
      return;
    }
    if (!this.conflicted && this.latestRevision > this.confirmedRevision) {
      void this.persistLatest(false);
    }
  }

  private setStatus(next: FileSaveStatus): void {
    this.status = next;
    this.options.onStatusChange?.(next);
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.persistLatest(false);
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private persistLatest(force: boolean): Promise<boolean> {
    if (this.saving || this.latestRevision === this.confirmedRevision) {
      return Promise.resolve(true);
    }
    if (!force && this.conflicted) {
      return Promise.resolve(false);
    }

    const run = async (): Promise<boolean> => {
      const runGeneration = this.generation;
      this.saving = true;
      this.setStatus({ kind: "saving" });
      const contents = this.latestContents;
      const revision = this.latestRevision;
      const persistFn =
        force && this.options.persistForce ? this.options.persistForce : this.options.persist;
      const result = await persistFn(contents);
      if (this.generation !== runGeneration) {
        this.saving = false;
        this.activePersist = null;
        if (!this.conflicted && this.latestRevision > this.confirmedRevision) {
          if (this.disposed) {
            void this.persistLatest(false);
          } else {
            const remainingDebounce = Math.max(
              0,
              this.options.debounceMs - (Date.now() - this.lastChangeAt),
            );
            this.schedule(remainingDebounce);
          }
        }
        return true;
      }
      const succeeded = result._tag === "Success";
      if (succeeded) {
        this.confirmedRevision = revision;
        this.conflicted = false;
        this.options.onConfirmed(contents);
        this.options.onSuccess?.(contents, result.value);
      } else if (result._tag === "Failure") {
        const classified = this.options.classifyFailure?.(result) ?? {
          kind: "error" as const,
          message: "Failed to save file.",
        };
        if (classified.kind === "conflict") {
          this.conflicted = true;
          this.clearTimer();
          this.setStatus(classified);
        } else {
          this.setStatus(classified);
        }
      }

      this.saving = false;
      this.activePersist = null;

      if (this.conflicted) {
        return false;
      }

      if (revision === this.latestRevision) {
        if (succeeded) {
          this.options.onPendingChange(false);
          this.setStatus({ kind: "saved" });
        }
        return succeeded;
      }

      if (!this.disposed) {
        this.setStatus({ kind: "dirty" });
      }
      const remainingDebounce = Math.max(
        0,
        this.options.debounceMs - (Date.now() - this.lastChangeAt),
      );
      if (this.disposed) {
        void this.persistLatest(false);
      } else {
        this.schedule(remainingDebounce);
      }
      return succeeded;
    };

    const promise = run();
    this.activePersist = promise;
    return promise;
  }
}
