// @effect-diagnostics globalDate:off - This isolated Electron preload does not run inside an Effect runtime.
import { webFrame } from "electron";
import { getElementContext } from "react-grab/primitives";
import type { PickedElementPayload, PickedElementStackFrame } from "@t3tools/contracts";

import { nextId } from "./types.ts";

const REACT_PROBE_ATTRIBUTE = "data-t3code-react-probe";

interface MainWorldReactProbeResult {
  readonly componentName: string | null;
  readonly stack: ReadonlyArray<PickedElementStackFrame>;
}

function toStackFrame(frame: {
  functionName?: string;
  fileName?: string;
  lineNumber?: number;
  columnNumber?: number;
}): PickedElementStackFrame {
  return {
    functionName: frame.functionName ?? null,
    fileName: frame.fileName ?? null,
    lineNumber: frame.lineNumber ?? null,
    columnNumber: frame.columnNumber ?? null,
  };
}

/**
 * Reads React fiber component metadata from the page's main JS world while
 * keeping `contextIsolation: true` enabled. Only plain primitive JSON crosses
 * back into the isolated preload world.
 */
async function probeMainWorldReactMetadata(
  element: Element,
): Promise<MainWorldReactProbeResult | null> {
  if (typeof webFrame?.executeJavaScript !== "function") return null;
  const token = nextId("probe");
  element.setAttribute(REACT_PROBE_ATTRIBUTE, token);
  try {
    const script = `(() => {
      try {
        const el = document.querySelector(${JSON.stringify(`[${REACT_PROBE_ATTRIBUTE}="${token}"]`)});
        if (!el) return null;
        const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
        if (!fiberKey) return null;
        let fiber = el[fiberKey];
        const stack = [];
        let componentName = null;
        const readTypeName = (type) => {
          if (!type) return null;
          if (typeof type === "function") return type.displayName || type.name || null;
          if (typeof type === "object") {
            return type.displayName || (type.render && (type.render.displayName || type.render.name)) || (type.type && readTypeName(type.type)) || null;
          }
          return null;
        };
        for (let depth = 0; fiber && depth < 40 && stack.length < 12; depth += 1) {
          const name = readTypeName(fiber.type);
          if (name && typeof name === "string") {
            if (!componentName) componentName = name;
            const src = fiber._debugSource;
            stack.push({
              functionName: name,
              fileName: src && typeof src.fileName === "string" ? src.fileName : null,
              lineNumber: src && typeof src.lineNumber === "number" ? src.lineNumber : null,
              columnNumber: src && typeof src.columnNumber === "number" ? src.columnNumber : null,
            });
          }
          fiber = fiber._debugOwner || fiber.return || null;
        }
        return { componentName, stack };
      } catch {
        return null;
      }
    })()`;
    const raw = (await webFrame.executeJavaScript(script, false)) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const record = raw as { componentName?: unknown; stack?: unknown };
    const componentName =
      typeof record.componentName === "string" && record.componentName.length > 0
        ? record.componentName
        : null;
    const stack: PickedElementStackFrame[] = Array.isArray(record.stack)
      ? record.stack.slice(0, 12).map((item) => {
          const frame = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
          return {
            functionName: typeof frame.functionName === "string" ? frame.functionName : null,
            fileName: typeof frame.fileName === "string" ? frame.fileName : null,
            lineNumber: typeof frame.lineNumber === "number" ? frame.lineNumber : null,
            columnNumber: typeof frame.columnNumber === "number" ? frame.columnNumber : null,
          };
        })
      : [];
    return { componentName, stack };
  } catch {
    return null;
  } finally {
    element.removeAttribute(REACT_PROBE_ATTRIBUTE);
  }
}

export async function captureElement(element: Element): Promise<PickedElementPayload | null> {
  try {
    const context = await getElementContext(element);
    let stack = (context.stack ?? []).map(toStackFrame);
    let componentName = context.componentName;
    if (componentName === null && stack.length === 0) {
      const mainWorld = await probeMainWorldReactMetadata(element);
      if (mainWorld) {
        componentName = mainWorld.componentName;
        stack = [...mainWorld.stack];
      }
    }
    return {
      pageUrl: location.href,
      pageTitle: document.title?.trim() || null,
      tagName: element.tagName.toLowerCase(),
      selector: context.selector,
      htmlPreview: context.htmlPreview ?? "",
      componentName,
      source: stack[0] ?? null,
      stack,
      styles: context.styles ?? "",
      pickedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
