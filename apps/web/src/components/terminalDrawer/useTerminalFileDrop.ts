import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { Terminal } from "@xterm/xterm";
import { type DragEvent as ReactDragEvent, type RefObject, useEffect, useState } from "react";
import {
  canResolveOsFilePaths,
  classifyTerminalFileDrop,
  collectTerminalDropInput,
  resolveOsFilePath,
  terminalFileDropPreviewsEqual,
  type TerminalFileDropPreview,
} from "../../lib/terminalFileDrop";
import { writeSystemMessage } from "../ThreadTerminalDrawer.logic";
import type { TerminalViewportSession } from "./useTerminalViewportSession";

export function useTerminalFileDrop(params: {
  readonly terminalRef: RefObject<Terminal | null>;
  readonly writeTerminal: TerminalViewportSession["writeTerminal"];
}) {
  const { terminalRef, writeTerminal } = params;
  const [fileDropPreview, setFileDropPreview] = useState<TerminalFileDropPreview | null>(null);

  const updateFileDropPreview = (preview: TerminalFileDropPreview | null) => {
    setFileDropPreview((current) =>
      terminalFileDropPreviewsEqual(current, preview) ? current : preview,
    );
  };
  const classifyCurrentFileDrop = (types: Iterable<string>) =>
    classifyTerminalFileDrop(Array.from(types), {
      canResolveOsFilePaths: canResolveOsFilePaths(),
    });
  const handleFileDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    const preview = classifyCurrentFileDrop(event.dataTransfer.types);
    if (preview.kind === "ignore") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = preview.kind === "accept" ? "copy" : "none";
    updateFileDropPreview(preview);
  };
  const handleFileDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    updateFileDropPreview(null);
  };
  const handleFileDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const preview = classifyCurrentFileDrop(event.dataTransfer.types);
    if (preview.kind === "ignore") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    updateFileDropPreview(null);
    if (preview.kind !== "accept") {
      return;
    }
    const input = collectTerminalDropInput({
      types: Array.from(event.dataTransfer.types),
      files: Array.from(event.dataTransfer.files),
      getData: (type) => event.dataTransfer.getData(type),
      resolveFilePath: (file) => resolveOsFilePath(file, window.desktopBridge?.getPathForFile),
      canResolveOsFilePaths: canResolveOsFilePaths(),
    });
    if (input === null || input.length === 0) {
      const activeTerminal = terminalRef.current;
      if (activeTerminal) {
        writeSystemMessage(activeTerminal, "Could not read a file path from that drop.");
      }
      return;
    }
    void (async () => {
      const result = await writeTerminal(input);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) {
          return;
        }
        const error = squashAtomCommandFailure(result);
        writeSystemMessage(
          activeTerminal,
          error instanceof Error ? error.message : "Failed to type the dropped path",
        );
      }
    })();
  };

  useEffect(() => {
    if (fileDropPreview === null) {
      return;
    }
    const clear = () => setFileDropPreview(null);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, [fileDropPreview]);

  return {
    fileDropPreview,
    handleFileDragOver,
    handleFileDragLeave,
    handleFileDrop,
  };
}
