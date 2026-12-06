import {
  DEFAULT_TERMINAL_ID,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalHistoryError,
  type TerminalEvent,
  type TerminalLayoutStreamEvent,
  type TerminalThreadLayout,
} from "@t3tools/contracts";
import { makeKeyedCoalescingWorker } from "@t3tools/shared/KeyedCoalescingWorker";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  encodeAgentCliResumeState,
  parseAgentCliResumeState,
  resumeStateFilePath,
  type AgentCliResumeState,
} from "../agentCliResume.ts";
import { encodeTerminalLaunchContext, launchContextFilePath } from "../launchContext.ts";
import {
  encodeTerminalThreadLayout,
  isThreadLayoutFileName,
  parseTerminalThreadLayout,
  reconcileTerminalThreadLayoutGroups,
  terminalIdsInThreadLayout,
  threadLayoutFilePath,
} from "../threadLayout.ts";
import {
  DEFAULT_PERSIST_DEBOUNCE_MS,
  TERMINAL_HISTORY_TRUNCATION_MARKER,
  advanceEventSequence,
  legacySafeThreadId,
  nowIso,
  terminalTextDecoder,
  terminalUtf8ByteLength,
  toSafeTerminalId,
  toSafeThreadId,
  toSessionKey,
  trimTerminalTextToUtf8Tail,
  type PersistHistoryRequest,
  type TerminalManagerState,
  type TerminalSessionState,
} from "./sessionState.ts";

export function capHistory(history: string, maxLines: number, maxBytes: number): string {
  if (history.length === 0) return history;
  const hasTrailingNewline = history.endsWith("\n");
  const lines = history.split("\n");
  if (hasTrailingNewline) {
    lines.pop();
  }
  const lineTruncated = lines.length > maxLines;
  const lineCapped = lineTruncated ? lines.slice(lines.length - maxLines).join("\n") : history;
  const candidate = lineTruncated && hasTrailingNewline ? `${lineCapped}\n` : lineCapped;
  const byteTruncated = terminalUtf8ByteLength(candidate) > maxBytes;
  if (!lineTruncated && !byteTruncated) return candidate;

  const markerBytes = terminalUtf8ByteLength(TERMINAL_HISTORY_TRUNCATION_MARKER);
  const withoutExistingMarker = candidate.startsWith(TERMINAL_HISTORY_TRUNCATION_MARKER)
    ? candidate.slice(TERMINAL_HISTORY_TRUNCATION_MARKER.length)
    : candidate;
  const retained = trimTerminalTextToUtf8Tail(
    withoutExistingMarker,
    Math.max(0, maxBytes - markerBytes),
  );
  return `${TERMINAL_HISTORY_TRUNCATION_MARKER}${retained}`;
}

export function capLoadedHistory(
  history: string,
  maxLines: number,
  maxBytes: number,
  sourcePrefixTruncated: boolean,
): string {
  const capped = capHistory(history, maxLines, maxBytes);
  if (!sourcePrefixTruncated || capped.startsWith(TERMINAL_HISTORY_TRUNCATION_MARKER)) {
    return capped;
  }
  const markerBytes = terminalUtf8ByteLength(TERMINAL_HISTORY_TRUNCATION_MARKER);
  return `${TERMINAL_HISTORY_TRUNCATION_MARKER}${trimTerminalTextToUtf8Tail(
    capped,
    Math.max(0, maxBytes - markerBytes),
  )}`;
}

function isCsiFinalByte(codePoint: number): boolean {
  return codePoint >= 0x40 && codePoint <= 0x7e;
}

function shouldStripCsiSequence(body: string, finalByte: string): boolean {
  if (finalByte === "n") {
    return true;
  }
  if (finalByte === "R" && /^[0-9;?]*$/.test(body)) {
    return true;
  }
  if (finalByte === "c" && /^[>0-9;?]*$/.test(body)) {
    return true;
  }
  // DECRQM mode queries (…$p) and DECRPM replies (…$y): replaying a stored
  // query makes the terminal answer again, and the shell echoes the answer as
  // junk at the prompt. The `$` guard keeps setters like DECSTR (!p) and
  // DECSCL ("p) intact.
  if ((finalByte === "p" || finalByte === "y") && /^[0-9;?]*\$$/.test(body)) {
    return true;
  }
  // XTVERSION query (>q). DECSCUSR (space-intermediate q) stays.
  if (finalByte === "q" && /^>[0-9;]*$/.test(body)) {
    return true;
  }
  // Kitty keyboard protocol query/reply (?u). Restore-cursor (bare u) stays.
  if (finalByte === "u" && body.startsWith("?")) {
    return true;
  }
  return false;
}

// DECRQSS ($q) and XTGETTCAP (+q) queries plus their replies ([01]$r / [01]+r):
// pure request/response traffic with no visual value, and replaying a stored
// query triggers a fresh reply.
function shouldStripDcsSequence(content: string): boolean {
  return /^[01]?[$+][qr]/.test(content);
}

function shouldStripOscSequence(content: string): boolean {
  // Queries with no emulator reply retry and flicker. Color *sets* must
  // reach xterm so the TUI can paint its palette.
  return /^(10|11|12);\?/.test(content);
}

function stripStringTerminator(value: string): string {
  if (value.endsWith("\u001b\\")) {
    return value.slice(0, -2);
  }
  const lastCharacter = value.at(-1);
  if (lastCharacter === "\u0007" || lastCharacter === "\u009c") {
    return value.slice(0, -1);
  }
  return value;
}

function findStringTerminatorIndex(input: string, start: number): number | null {
  for (let index = start; index < input.length; index += 1) {
    const codePoint = input.charCodeAt(index);
    if (codePoint === 0x07 || codePoint === 0x9c) {
      return index + 1;
    }
    if (codePoint === 0x1b && input.charCodeAt(index + 1) === 0x5c) {
      return index + 2;
    }
  }
  return null;
}

function isEscapeIntermediateByte(codePoint: number): boolean {
  return codePoint >= 0x20 && codePoint <= 0x2f;
}

function isEscapeFinalByte(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x7e;
}

function findEscapeSequenceEndIndex(input: string, start: number): number | null {
  let cursor = start;
  while (cursor < input.length && isEscapeIntermediateByte(input.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= input.length) {
    return null;
  }
  return isEscapeFinalByte(input.charCodeAt(cursor)) ? cursor + 1 : start + 1;
}

export function sanitizeTerminalHistoryChunk(
  pendingControlSequence: string,
  data: string,
): { visibleText: string; pendingControlSequence: string } {
  const input = `${pendingControlSequence}${data}`;
  let visibleText = "";
  let index = 0;

  const append = (value: string) => {
    visibleText += value;
  };

  while (index < input.length) {
    const codePoint = input.charCodeAt(index);

    if (codePoint === 0x1b) {
      const nextCodePoint = input.charCodeAt(index + 1);
      if (Number.isNaN(nextCodePoint)) {
        return { visibleText, pendingControlSequence: input.slice(index) };
      }

      if (nextCodePoint === 0x5b) {
        let cursor = index + 2;
        while (cursor < input.length) {
          if (isCsiFinalByte(input.charCodeAt(cursor))) {
            const sequence = input.slice(index, cursor + 1);
            const body = input.slice(index + 2, cursor);
            if (!shouldStripCsiSequence(body, input[cursor] ?? "")) {
              append(sequence);
            }
            index = cursor + 1;
            break;
          }
          cursor += 1;
        }
        if (cursor >= input.length) {
          return { visibleText, pendingControlSequence: input.slice(index) };
        }
        continue;
      }

      if (
        nextCodePoint === 0x5d ||
        nextCodePoint === 0x50 ||
        nextCodePoint === 0x5e ||
        nextCodePoint === 0x5f
      ) {
        const terminatorIndex = findStringTerminatorIndex(input, index + 2);
        if (terminatorIndex === null) {
          return { visibleText, pendingControlSequence: input.slice(index) };
        }
        const sequence = input.slice(index, terminatorIndex);
        const content = stripStringTerminator(input.slice(index + 2, terminatorIndex));
        const strip =
          (nextCodePoint === 0x5d && shouldStripOscSequence(content)) ||
          (nextCodePoint === 0x50 && shouldStripDcsSequence(content));
        if (!strip) {
          append(sequence);
        }
        index = terminatorIndex;
        continue;
      }

      const escapeSequenceEndIndex = findEscapeSequenceEndIndex(input, index + 1);
      if (escapeSequenceEndIndex === null) {
        return { visibleText, pendingControlSequence: input.slice(index) };
      }
      append(input.slice(index, escapeSequenceEndIndex));
      index = escapeSequenceEndIndex;
      continue;
    }

    if (codePoint === 0x9b) {
      let cursor = index + 1;
      while (cursor < input.length) {
        if (isCsiFinalByte(input.charCodeAt(cursor))) {
          const sequence = input.slice(index, cursor + 1);
          const body = input.slice(index + 1, cursor);
          if (!shouldStripCsiSequence(body, input[cursor] ?? "")) {
            append(sequence);
          }
          index = cursor + 1;
          break;
        }
        cursor += 1;
      }
      if (cursor >= input.length) {
        return { visibleText, pendingControlSequence: input.slice(index) };
      }
      continue;
    }

    if (codePoint === 0x9d || codePoint === 0x90 || codePoint === 0x9e || codePoint === 0x9f) {
      const terminatorIndex = findStringTerminatorIndex(input, index + 1);
      if (terminatorIndex === null) {
        return { visibleText, pendingControlSequence: input.slice(index) };
      }
      const sequence = input.slice(index, terminatorIndex);
      const content = stripStringTerminator(input.slice(index + 1, terminatorIndex));
      const strip =
        (codePoint === 0x9d && shouldStripOscSequence(content)) ||
        (codePoint === 0x90 && shouldStripDcsSequence(content));
      if (!strip) {
        append(sequence);
      }
      index = terminatorIndex;
      continue;
    }

    append(input[index] ?? "");
    index += 1;
  }

  return { visibleText, pendingControlSequence: "" };
}

export interface TerminalPersistenceDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly logsDir: string;
  readonly historyLineLimit: number;
  readonly historyByteLimit: number;
  readonly threadLayouts: Map<string, TerminalThreadLayout>;
  readonly terminalLayoutListeners: Set<(event: TerminalLayoutStreamEvent) => Effect.Effect<void>>;
  readonly publishEvent: (event: TerminalEvent) => Effect.Effect<void>;
  readonly readManagerState: Effect.Effect<TerminalManagerState>;
}

export const makeTerminalPersistence = Effect.fnUntraced(function* (deps: TerminalPersistenceDeps) {
  const {
    fileSystem,
    path,
    logsDir,
    historyLineLimit,
    historyByteLimit,
    threadLayouts,
    terminalLayoutListeners,
    publishEvent,
    readManagerState,
  } = deps;

  const historyPath = (threadId: string, terminalId: string) => {
    const threadPart = toSafeThreadId(threadId);
    if (terminalId === DEFAULT_TERMINAL_ID) {
      return path.join(logsDir, `${threadPart}.log`);
    }
    return path.join(logsDir, `${threadPart}_${toSafeTerminalId(terminalId)}.log`);
  };

  const resumePath = (threadId: string, terminalId: string) =>
    resumeStateFilePath(historyPath(threadId, terminalId));

  const launchPath = (threadId: string, terminalId: string) =>
    launchContextFilePath(historyPath(threadId, terminalId));

  const layoutPath = (threadId: string) =>
    threadLayoutFilePath(historyPath(threadId, DEFAULT_TERMINAL_ID));

  const legacyHistoryPath = (threadId: string) =>
    path.join(logsDir, `${legacySafeThreadId(threadId)}.log`);

  const persistThreadLayoutGroups = Effect.fn("terminal.persistThreadLayoutGroups")(function* (
    threadId: string,
    groups: TerminalThreadLayout["groups"],
    broadcast: boolean,
    forceRevision: boolean = false,
  ) {
    const current = threadLayouts.get(threadId);
    if (!forceRevision && current?.groups === groups) {
      return current;
    }
    const next: TerminalThreadLayout = {
      threadId,
      revision: (current?.revision ?? 0) + 1,
      groups,
      updatedAt: yield* nowIso,
    };
    threadLayouts.set(threadId, next);
    yield* fileSystem.writeFileString(layoutPath(threadId), encodeTerminalThreadLayout(next)).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to persist terminal thread layout", {
          threadId,
          error,
        }),
      ),
    );
    if (broadcast) {
      const event: TerminalLayoutStreamEvent = { type: "layout", layout: next };
      for (const listener of terminalLayoutListeners) {
        yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
      }
    }
    return next;
  });

  const ensureTerminalInThreadLayout = Effect.fn("terminal.ensureTerminalInThreadLayout")(
    function* (threadId: string, terminalId: string) {
      const current = threadLayouts.get(threadId);
      const terminalIds = current ? terminalIdsInThreadLayout(current.groups) : [];
      if (!terminalIds.includes(terminalId)) {
        terminalIds.push(terminalId);
      }
      const groups = reconcileTerminalThreadLayoutGroups(current?.groups ?? [], terminalIds);
      yield* persistThreadLayoutGroups(threadId, groups, false);
    },
  );

  const removeTerminalFromThreadLayout = Effect.fn("terminal.removeTerminalFromThreadLayout")(
    function* (threadId: string, terminalId: string) {
      const current = threadLayouts.get(threadId);
      if (!current) {
        return;
      }
      const terminalIds = terminalIdsInThreadLayout(current.groups).filter(
        (candidate) => candidate !== terminalId,
      );
      const groups = reconcileTerminalThreadLayoutGroups(current.groups, terminalIds);
      yield* persistThreadLayoutGroups(threadId, groups, false);
    },
  );

  const persistWorker = yield* makeKeyedCoalescingWorker<
    string,
    PersistHistoryRequest,
    never,
    never
  >({
    merge: (current, next) => ({
      history: next.history,
      immediate: current.immediate || next.immediate,
    }),
    process: Effect.fnUntraced(function* (sessionKey, request) {
      if (!request.immediate) {
        yield* Effect.sleep(DEFAULT_PERSIST_DEBOUNCE_MS);
      }

      const [threadId, terminalId] = sessionKey.split("\u0000");
      if (!threadId || !terminalId) {
        return;
      }

      yield* fileSystem.writeFileString(historyPath(threadId, terminalId), request.history).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to persist terminal history", {
            threadId,
            terminalId,
            error,
          }),
        ),
      );
    }),
  });

  const queuePersist = Effect.fnUntraced(function* (
    threadId: string,
    terminalId: string,
    history: string,
  ) {
    yield* persistWorker.enqueue(toSessionKey(threadId, terminalId), {
      history,
      immediate: false,
    });
  });

  const flushPersist = Effect.fn("terminal.flushPersist")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* persistWorker.drainKey(toSessionKey(threadId, terminalId));
  });

  const persistHistory = Effect.fn("terminal.persistHistory")(function* (
    threadId: string,
    terminalId: string,
    history: string,
  ) {
    yield* persistWorker.enqueue(toSessionKey(threadId, terminalId), {
      history,
      immediate: true,
    });
    yield* flushPersist(threadId, terminalId);
  });

  const persistAgentCliResumeState = Effect.fn("terminal.persistAgentCliResumeState")(function* (
    threadId: string,
    terminalId: string,
    state: AgentCliResumeState,
  ) {
    const updatedAt = yield* nowIso;
    yield* fileSystem
      .writeFileString(
        resumePath(threadId, terminalId),
        encodeAgentCliResumeState(state, updatedAt),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to persist terminal CLI resume state", {
            threadId,
            terminalId,
            error,
          }),
        ),
      );
  });

  /** A launch file marks a session that should survive a server restart;
      written on spawn, removed when the session ends on purpose. */
  const persistLaunchContext = Effect.fn("terminal.persistLaunchContext")(function* (
    session: TerminalSessionState,
  ) {
    const updatedAt = yield* nowIso;
    yield* fileSystem
      .writeFileString(
        launchPath(session.threadId, session.terminalId),
        encodeTerminalLaunchContext(
          {
            threadId: session.threadId,
            terminalId: session.terminalId,
            cwd: session.cwd,
            worktreePath: session.worktreePath,
            runtimeEnv: session.runtimeEnv,
            cols: session.cols,
            rows: session.rows,
          },
          updatedAt,
        ),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to persist terminal launch context", {
            threadId: session.threadId,
            terminalId: session.terminalId,
            error,
          }),
        ),
      );
  });

  const deleteLaunchContext = Effect.fn("terminal.deleteLaunchContext")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* fileSystem
      .remove(launchPath(threadId, terminalId), { force: true })
      .pipe(Effect.catch(() => Effect.void));
  });

  const readAgentCliResumeState = Effect.fn("terminal.readAgentCliResumeState")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<AgentCliResumeState | null> {
    const raw = yield* fileSystem
      .readFileString(resumePath(threadId, terminalId))
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (raw === null) {
      return null;
    }
    return parseAgentCliResumeState(raw);
  });

  const clearSessionHistory = Effect.fn("terminal.clearSessionHistory")(function* (
    session: TerminalSessionState,
  ) {
    session.history = "";
    session.screen?.reset();
    session.pendingHistoryControlSequence = "";
    session.pendingProcessEvents = [];
    session.pendingProcessEventIndex = 0;
    session.pendingProcessEventBytes = 0;
    session.processEventDrainRunning = false;
    const eventStamp = advanceEventSequence(session);
    yield* persistHistory(session.threadId, session.terminalId, session.history);
    yield* publishEvent({
      type: "cleared",
      threadId: session.threadId,
      terminalId: session.terminalId,
      sequence: eventStamp.sequence,
    });
  });

  const readHistoryTail = Effect.fn("terminal.readHistoryTail")(function* (filePath: string) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(filePath, { flag: "r" });
        const info = yield* file.stat;
        // Read a few extra bytes so a cut through a UTF-8 code point can be
        // skipped without reducing the usable history budget. The allocation
        // stays O(configured history size), even for legacy multi-gigabyte logs.
        const readBudget = BigInt(historyByteLimit + 4);
        const readSize = info.size > readBudget ? readBudget : info.size;
        const fileOffset = info.size - readSize;
        if (fileOffset > 0n) {
          yield* file.seek(fileOffset, "start");
        }

        const chunks: Uint8Array[] = [];
        let remaining = Number(readSize);
        let total = 0;
        while (remaining > 0) {
          const next = yield* file.readAlloc(remaining);
          if (Option.isNone(next)) break;
          chunks.push(next.value);
          total += next.value.byteLength;
          remaining -= next.value.byteLength;
        }
        const bytes = new Uint8Array(total);
        let targetOffset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, targetOffset);
          targetOffset += chunk.byteLength;
        }

        // A tail seek may land inside a multi-byte code point. Continuation
        // bytes cannot begin valid UTF-8, so skip only those leading fragments.
        let decodeOffset = 0;
        if (fileOffset > 0n) {
          while (decodeOffset < bytes.byteLength && (bytes[decodeOffset]! & 0xc0) === 0x80) {
            decodeOffset += 1;
          }
        }
        return {
          history: terminalTextDecoder.decode(bytes.subarray(decodeOffset)),
          sourcePrefixTruncated: fileOffset > 0n,
        } as const;
      }),
    );
  });

  const readHistory = Effect.fn("terminal.readHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    const nextPath = historyPath(threadId, terminalId);
    if (
      yield* fileSystem
        .exists(nextPath)
        .pipe(
          Effect.mapError(
            (cause) => new TerminalHistoryError({ operation: "read", threadId, terminalId, cause }),
          ),
        )
    ) {
      const loaded = yield* readHistoryTail(nextPath).pipe(
        Effect.mapError(
          (cause) => new TerminalHistoryError({ operation: "read", threadId, terminalId, cause }),
        ),
      );
      const capped = capLoadedHistory(
        loaded.history,
        historyLineLimit,
        historyByteLimit,
        loaded.sourcePrefixTruncated,
      );
      if (loaded.sourcePrefixTruncated || capped !== loaded.history) {
        yield* fileSystem
          .writeFileString(nextPath, capped)
          .pipe(
            Effect.mapError(
              (cause) =>
                new TerminalHistoryError({ operation: "truncate", threadId, terminalId, cause }),
            ),
          );
      }
      return capped;
    }

    if (terminalId !== DEFAULT_TERMINAL_ID) {
      return "";
    }

    const legacyPath = legacyHistoryPath(threadId);
    if (
      !(yield* fileSystem
        .exists(legacyPath)
        .pipe(
          Effect.mapError(
            (cause) =>
              new TerminalHistoryError({ operation: "migrate", threadId, terminalId, cause }),
          ),
        ))
    ) {
      return "";
    }

    const loaded = yield* readHistoryTail(legacyPath).pipe(
      Effect.mapError(
        (cause) => new TerminalHistoryError({ operation: "migrate", threadId, terminalId, cause }),
      ),
    );
    const capped = capLoadedHistory(
      loaded.history,
      historyLineLimit,
      historyByteLimit,
      loaded.sourcePrefixTruncated,
    );
    yield* fileSystem
      .writeFileString(nextPath, capped)
      .pipe(
        Effect.mapError(
          (cause) =>
            new TerminalHistoryError({ operation: "migrate", threadId, terminalId, cause }),
        ),
      );
    yield* fileSystem.remove(legacyPath, { force: true }).pipe(
      Effect.catch((cleanupError) =>
        Effect.logWarning("failed to remove legacy terminal history", {
          threadId,
          error: cleanupError,
        }),
      ),
    );
    return capped;
  });

  const deleteHistory = Effect.fn("terminal.deleteHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* fileSystem.remove(historyPath(threadId, terminalId), { force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to delete terminal history", {
          threadId,
          terminalId,
          error,
        }),
      ),
    );
    yield* fileSystem.remove(resumePath(threadId, terminalId), { force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to delete terminal CLI resume state", {
          threadId,
          terminalId,
          error,
        }),
      ),
    );
    if (terminalId === DEFAULT_TERMINAL_ID) {
      yield* fileSystem.remove(legacyHistoryPath(threadId), { force: true }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to delete terminal history", {
            threadId,
            terminalId,
            error,
          }),
        ),
      );
    }
  });

  const deleteAllHistoryForThread = Effect.fn("terminal.deleteAllHistoryForThread")(function* (
    threadId: string,
  ) {
    const threadPrefix = `${toSafeThreadId(threadId)}_`;
    const entries = yield* fileSystem
      .readDirectory(logsDir, { recursive: false })
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    yield* Effect.forEach(
      entries.filter(
        (name) =>
          name === `${toSafeThreadId(threadId)}.log` ||
          name === `${toSafeThreadId(threadId)}.resume.json` ||
          name === `${legacySafeThreadId(threadId)}.log` ||
          name.startsWith(threadPrefix),
      ),
      (name) =>
        fileSystem.remove(path.join(logsDir, name), { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal histories for thread", {
              threadId,
              error,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const assertValidCwd = Effect.fn("terminal.assertValidCwd")(function* (cwd: string) {
    const stats = yield* fileSystem.stat(cwd).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? new TerminalCwdNotFoundError({ cwd })
            : new TerminalCwdStatError({ cwd, cause }),
      }),
    );
    if (stats.type !== "Directory") {
      return yield* new TerminalCwdNotDirectoryError({ cwd });
    }
  });

  const loadPersistedThreadLayouts = Effect.fn("terminal.loadPersistedThreadLayouts")(function* () {
    const names = yield* fileSystem
      .readDirectory(logsDir)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    for (const name of names.filter(isThreadLayoutFileName)) {
      const raw = yield* fileSystem
        .readFileString(path.join(logsDir, name))
        .pipe(Effect.catch(() => Effect.succeed("")));
      const layout = raw.length > 0 ? parseTerminalThreadLayout(raw) : null;
      if (layout !== null) {
        threadLayouts.set(layout.threadId, layout);
      }
    }
  });

  const reconcilePersistedThreadLayouts = Effect.fn("terminal.reconcilePersistedThreadLayouts")(
    function* () {
      const state = yield* readManagerState;
      const terminalIdsByThread = new Map<string, string[]>();
      for (const session of state.sessions.values()) {
        const terminalIds = terminalIdsByThread.get(session.threadId) ?? [];
        terminalIds.push(session.terminalId);
        terminalIdsByThread.set(session.threadId, terminalIds);
      }

      const threadIds = new Set([...threadLayouts.keys(), ...terminalIdsByThread.keys()]);
      for (const threadId of threadIds) {
        const current = threadLayouts.get(threadId);
        const groups = reconcileTerminalThreadLayoutGroups(
          current?.groups ?? [],
          terminalIdsByThread.get(threadId) ?? [],
        );
        yield* persistThreadLayoutGroups(threadId, groups, false);
      }
    },
  );

  return {
    historyPath,
    resumePath,
    launchPath,
    layoutPath,
    legacyHistoryPath,
    persistThreadLayoutGroups,
    ensureTerminalInThreadLayout,
    removeTerminalFromThreadLayout,
    queuePersist,
    flushPersist,
    persistHistory,
    persistAgentCliResumeState,
    persistLaunchContext,
    deleteLaunchContext,
    readAgentCliResumeState,
    clearSessionHistory,
    readHistory,
    deleteHistory,
    deleteAllHistoryForThread,
    assertValidCwd,
    loadPersistedThreadLayouts,
    reconcilePersistedThreadLayouts,
  };
});

export type TerminalPersistence = Effect.Success<ReturnType<typeof makeTerminalPersistence>>;
