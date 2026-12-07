import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"]);

function normalizeClipboardText(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function extractComposerTransferToken(html: string): string | null {
  const match = /data-solla-composer-transfer\s*=\s*["']([^"']+)["']/iu.exec(html);
  const token = match?.[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

function clipboardHtmlPreservesTransfer(readHtml: string, writtenHtml: string): boolean {
  if (readHtml.includes(writtenHtml)) return true;
  const writtenToken = extractComposerTransferToken(writtenHtml);
  if (writtenToken === null) return false;
  return extractComposerTransferToken(readHtml) === writtenToken;
}

export function parseSafeExternalUrl(rawUrl: unknown): Option.Option<string> {
  if (typeof rawUrl !== "string") {
    return Option.none();
  }

  try {
    const url = new URL(rawUrl);
    return SAFE_EXTERNAL_PROTOCOLS.has(url.protocol) ? Option.some(url.href) : Option.none();
  } catch {
    return Option.none();
  }
}

export class ElectronShell extends Context.Service<
  ElectronShell,
  {
    readonly openExternal: (rawUrl: unknown) => Effect.Effect<boolean>;
    readonly revealFile: (path: string) => Effect.Effect<void>;
    /**
     * Hand a file to whatever the OS has registered for it.
     *
     * Distinct from revealFile, which only highlights it in Finder/Explorer.
     * This is the answer for formats the in-app panel cannot render - a .docx,
     * a ProRes .mov, a .psd - where the useful behaviour is the user's own
     * application, not an apology. Resolves to the OS error string, or empty
     * on success, which is Electron's own contract for openPath.
     */
    readonly openPath: (path: string) => Effect.Effect<string>;
    readonly copyText: (text: string) => Effect.Effect<void>;
    readonly writeComposerClipboard: (input: {
      readonly text: string;
      readonly html: string;
      readonly imagePng: Uint8Array;
    }) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/electron/ElectronShell") {}

export const make = ElectronShell.of({
  openExternal: (rawUrl) =>
    Option.match(parseSafeExternalUrl(rawUrl), {
      onNone: () => Effect.succeed(false),
      onSome: (externalUrl) =>
        Effect.promise(() =>
          Electron.shell.openExternal(externalUrl).then(
            () => true,
            () => false,
          ),
        ),
    }),
  revealFile: (path) => Effect.sync(() => Electron.shell.showItemInFolder(path)),
  openPath: (path) =>
    Effect.promise(() => Electron.shell.openPath(path)).pipe(
      Effect.orElseSucceed(() => "Could not open the file."),
    ),
  copyText: (text) =>
    Effect.sync(() => {
      Electron.clipboard.writeText(text);
    }),
  writeComposerClipboard: (input) =>
    Effect.sync(() => {
      try {
        const image = Electron.nativeImage.createFromBuffer(Buffer.from(input.imagePng));
        if (image.isEmpty()) return false;

        Electron.clipboard.write({
          text: input.text,
          html: input.html,
          image,
        });

        // A successful API call is not enough: Chromium's async clipboard path
        // succeeds on macOS while silently keeping only the bitmap. Verify all
        // representations before the renderer is allowed to clear the draft.
        return (
          normalizeClipboardText(Electron.clipboard.readText()) ===
            normalizeClipboardText(input.text) &&
          clipboardHtmlPreservesTransfer(Electron.clipboard.readHTML(), input.html) &&
          !Electron.clipboard.readImage().isEmpty()
        );
      } catch {
        return false;
      }
    }),
});

export const layer = Layer.succeed(ElectronShell, make);
