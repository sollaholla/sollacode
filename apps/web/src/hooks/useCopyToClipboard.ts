import * as React from "react";
import * as Schema from "effect/Schema";
import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

export class ClipboardApiUnavailableError extends Schema.TaggedErrorClass<ClipboardApiUnavailableError>()(
  "ClipboardApiUnavailableError",
  {
    target: Schema.String,
    operation: Schema.optional(Schema.Literals(["copy", "read"])),
  },
) {
  override get message(): string {
    const verb = this.operation === "read" ? "reading" : "copying";
    return `Clipboard API is unavailable while ${verb} ${this.target}.`;
  }
}

export class ClipboardWriteError extends Schema.TaggedErrorClass<ClipboardWriteError>()(
  "ClipboardWriteError",
  {
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to copy ${this.target} to the clipboard.`;
  }
}

export class ClipboardReadError extends Schema.TaggedErrorClass<ClipboardReadError>()(
  "ClipboardReadError",
  {
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read ${this.target} from the clipboard.`;
  }
}

export async function readTextFromClipboard(target = "text"): Promise<string> {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    !navigator.clipboard?.readText
  ) {
    throw new ClipboardApiUnavailableError({
      target,
      operation: "read",
    });
  }

  try {
    return await navigator.clipboard.readText();
  } catch (cause) {
    throw new ClipboardReadError({
      target,
      cause,
    });
  }
}

function hasLegacyCopyCommand(): boolean {
  return (
    typeof document !== "undefined" &&
    typeof document.createElement === "function" &&
    Boolean(document.body) &&
    typeof document.execCommand === "function"
  );
}

function tryLegacyCopyText(value: string): boolean {
  if (!hasLegacyCopyCommand()) {
    return false;
  }
  const activeElement =
    typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.focus({ preventScroll: true });
  textarea.select();
  textarea.setSelectionRange(0, value.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    activeElement?.focus({ preventScroll: true });
  }
}

function hasAsyncWriteClipboard(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function"
  );
}

/**
 * Whether `writeTextToClipboard` has either the async Clipboard API or the
 * plain-HTTP `document.execCommand("copy")` fallback available.
 */
export function canWriteTextToClipboard(): boolean {
  return hasAsyncWriteClipboard() || hasLegacyCopyCommand();
}

export async function writeTextToClipboard(value: string, target = "text") {
  const hasAsyncClipboard = hasAsyncWriteClipboard();
  const hasLegacyClipboard = hasLegacyCopyCommand();

  if (!hasAsyncClipboard && !hasLegacyClipboard) {
    throw new ClipboardApiUnavailableError({
      target,
    });
  }

  if (!value) return false;

  if (hasAsyncClipboard) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (cause) {
      if (tryLegacyCopyText(value)) {
        return true;
      }
      throw new ClipboardWriteError({
        target,
        cause,
      });
    }
  }

  if (tryLegacyCopyText(value)) {
    return true;
  }

  throw new ClipboardApiUnavailableError({
    target,
  });
}

export function useCopyToClipboard<TContext = void>({
  timeout = 2000,
  target = "text",
  onCopy,
  onError,
}: {
  timeout?: number;
  target?: string;
  onCopy?: (ctx: TContext) => void;
  onError?: (error: Error, ctx: TContext) => void;
} = {}): { copyToClipboard: (value: string, ctx: TContext) => void; isCopied: boolean } {
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutIdRef = React.useRef<NodeJS.Timeout | null>(null);
  const onCopyRef = React.useRef(onCopy);
  const onErrorRef = React.useRef(onError);
  const targetRef = React.useRef(target);
  const timeoutRef = React.useRef(timeout);

  useIsomorphicLayoutEffect(() => {
    onCopyRef.current = onCopy;
    onErrorRef.current = onError;
    targetRef.current = target;
    timeoutRef.current = timeout;
  });

  const copyToClipboard = React.useCallback((value: string, ctx: TContext): void => {
    void writeTextToClipboard(value, targetRef.current).then(
      (didCopy) => {
        if (!didCopy) return;
        if (timeoutIdRef.current) {
          clearTimeout(timeoutIdRef.current);
        }
        setIsCopied(true);

        onCopyRef.current?.(ctx);

        if (timeoutRef.current !== 0) {
          timeoutIdRef.current = setTimeout(() => {
            setIsCopied(false);
            timeoutIdRef.current = null;
          }, timeoutRef.current);
        }
      },
      (error) => {
        console.error(error);
        onErrorRef.current?.(error, ctx);
      },
    );
  }, []);

  // Cleanup timeout on unmount
  React.useEffect(() => {
    return (): void => {
      if (timeoutIdRef.current) {
        clearTimeout(timeoutIdRef.current);
      }
    };
  }, []);

  return { copyToClipboard, isCopied };
}
