import type {
  PreviewAutomationSelectOptionInput,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationTypeInput,
  PreviewAutomationUploadInput,
  PreviewAutomationUploadResult,
} from "@t3tools/contracts";
import { PreviewCredentialKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { validateDesktopAutomationUploadPath } from "../../uploadPathPolicy.ts";
import { toFramePoint } from "../../frameInputRouting.ts";
import {
  previewAutomationEvaluationDetail,
  PreviewAutomationEvaluationError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationTargetInCrossOriginFrameError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTargetNotFoundError,
  PreviewCredentialTargetRejectedError,
  PreviewOperationError,
} from "../../PreviewErrors.ts";
import { PREVIEW_EDIT_TARGET_JS, PREVIEW_INSERT_TEXT_JS } from "../../PreviewInjectedScripts.ts";
import {
  CODE_CREDENTIAL_INPUT_TYPES,
  HELD_FILE_CHOOSER_TTL_MS,
  USERNAME_CREDENTIAL_INPUT_TYPES,
  splitFrameLocator,
  type AutomationInputOptions,
  type EditTargetRule,
} from "../../previewManagerHelpers.ts";

import type { BrowserControlSession, CdpEvaluationResult, SendCommand } from "../previewHelpers.ts";
import type { PreviewControlContext } from "../previewControlContext.ts";
import type { AutomationInputTurn } from "./inputTurn.ts";

export function makeFormAutomationActions(
  ctx: PreviewControlContext,
  withAutomationInputTurn: AutomationInputTurn,
) {
  const {
    fileSystem,
    environment,
    path,
    pendingFileChoosers,
    filledSecretsByTab,
    currentMillis,
    encodeJson,
    requireWebContents,
    mouseInputTargetAt,
    focusedFrameSession,
    withControlSession,
    evaluateWithDebugger,
    automationLocator,
    automationSelectorDiagnostics,
    ensurePlaywrightInjected,
  } = ctx;

  const typeIntoAutomationTarget = Effect.fn("PreviewManager.typeIntoAutomationTarget")(function* (
    tabId: string,
    send: SendCommand,
    input: PreviewAutomationTypeInput,
    rule: EditTargetRule = "any",
    control?: BrowserControlSession,
  ) {
    const locator = automationLocator(input);
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    let point = input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : null;
    // A field inside a cross-origin iframe (Azure's blades) is edited in that
    // frame's own session. Saved credentials never are: they are filed under
    // the tab's site, and another site's frame must not receive them.
    let sessionId: string | undefined;
    if (!locator && control !== undefined && rule === "any") {
      if (point) {
        const target = yield* mouseInputTargetAt(control, send, point);
        sessionId = target.sessionId;
        point = toFramePoint(target.transform, point);
      } else {
        sessionId = yield* focusedFrameSession(control, send);
      }
    }
    const targetJson = yield* encodeJson(
      { operation: "automationType.encodeTarget", tabId },
      locator
        ? { kind: "locator", parts: splitFrameLocator(locator) }
        : point
          ? { kind: "point", x: point.x, y: point.y }
          : { kind: "focused" },
    );
    const textJson = yield* encodeJson(
      { operation: "automationType.encodeText", tabId },
      input.text.replace(/\r\n?/g, "\n"),
    );
    const allowedInputTypes =
      rule === "password"
        ? ["password"]
        : rule === "code"
          ? CODE_CREDENTIAL_INPUT_TYPES
          : rule === "username"
            ? USERNAME_CREDENTIAL_INPUT_TYPES
            : null;
    const allowedInputTypesJson = yield* encodeJson(
      { operation: "automationType.encodeRule", tabId },
      allowedInputTypes,
    );
    const result = yield* evaluateWithDebugger<
      | { ok: true }
      | { insertionFailed: true }
      | { invalidSelector: true; message: string }
      | { notEditable: true }
      | { notFound: true }
      | { crossOriginFrame: true }
      | { credentialFieldRejected: true }
    >(
      tabId,
      send,
      `(async () => {
          try {
            const target = ${PREVIEW_EDIT_TARGET_JS}(${targetJson}, (part, root) => {
              const injected = globalThis.__t3PlaywrightInjected;
              return injected.querySelector(injected.parseSelector(part), root, true);
            });
            if (!target.element) return target;
            const element = target.element;
            // Tag names, not instanceof: a field in an iframe is from that frame's realm.
            const allowedInputTypes = ${allowedInputTypesJson};
            if (allowedInputTypes && !(element.tagName === "INPUT" && allowedInputTypes.includes(element.type))) {
              return { credentialFieldRejected: true };
            }
            const textControl =
              element.tagName === "TEXTAREA" ||
              (element.tagName === "INPUT" &&
                !new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]).has(element.type));
            const editable = textControl || element.isContentEditable;
            if (!editable || element.disabled || element.readOnly) return { notEditable: true };
            const doc = element.ownerDocument;
            element.focus();
            if (doc.activeElement !== element) return { notEditable: true };
            const clear = ${input.clear ?? false};
            if (clear) {
              if (textControl) {
                element.select();
              } else {
                const range = doc.createRange();
                range.selectNodeContents(element);
                const selection = doc.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
              }
            }
            // Insert once inside this document, then observe the editor commit.
            // Native keyboard dispatch can target a different focused widget.
            const text = ${textJson};
            if (!await ${PREVIEW_INSERT_TEXT_JS}(element, text, clear, textControl)) {
              return { insertionFailed: true };
            }
            return { ok: true };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId, sessionId },
    );
    if ("insertionFailed" in result) {
      return yield* new PreviewOperationError({
        operation: "automationType.textDidNotReachGuest",
        tabId,
        cause: new Error("The target rejected document-scoped text insertion."),
      });
    }
    if ("invalidSelector" in result) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "type",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: result.message.length,
        cause: result,
      });
    }
    if ("notFound" in result) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "type",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("notEditable" in result) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("crossOriginFrame" in result) {
      return yield* new PreviewAutomationTargetInCrossOriginFrameError({
        tabId,
        credentialFill: rule !== "any",
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("credentialFieldRejected" in result && rule !== "any") {
      return yield* new PreviewCredentialTargetRejectedError({
        tabId,
        credentialKind: rule,
        ...automationSelectorDiagnostics(input),
      });
    }
  });

  const performAutomationType = Effect.fn("PreviewManager.performAutomationType")(function* (
    tabId: string,
    input: PreviewAutomationTypeInput,
    send: SendCommand,
    rule: EditTargetRule = "any",
    control?: BrowserControlSession,
  ) {
    // No native focus, mouse events, or keyboard packets: the renderer owns
    // this edit atomically even if the user is typing in the app at the same time.
    yield* send("Runtime.enable");
    yield* typeIntoAutomationTarget(tabId, send, input, rule, control);
  });

  const automationType = Effect.fn("PreviewManager.automationType")(function* (
    tabId: string,
    input: PreviewAutomationTypeInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "type",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(
          tabId,
          wc,
          "type",
          (send, _sendCleanup, control) =>
            performAutomationType(tabId, input, send, "any", control),
          options?.remoteUserInput,
        );
      }),
      options,
    );
  });

  /**
   * Types a saved secret. A password goes only into an `<input type="password">`,
   * since any other target leaves it in plain view; a PIN or code may also go
   * into a single-line text, tel, number, or search input, because sites
   * collect those in plain view themselves. The tab remembers the secret, so
   * evaluations and snapshots return it masked.
   */
  const automationFillCredential = Effect.fn("PreviewManager.automationFillCredential")(function* (
    tabId: string,
    kind: PreviewCredentialKind,
    input: PreviewAutomationTypeInput,
    options?: AutomationInputOptions,
  ) {
    if (input.text.length > 0) {
      const secrets = filledSecretsByTab.get(tabId) ?? new Set<string>();
      secrets.add(input.text);
      filledSecretsByTab.set(tabId, secrets);
    }
    yield* withAutomationInputTurn(
      "type",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(tabId, wc, "type", (send) =>
          performAutomationType(tabId, input, send, kind),
        );
      }),
      options,
    );
  });

  const performAutomationUpload = Effect.fn("PreviewManager.performAutomationUpload")(function* (
    tabId: string,
    webContentsId: number,
    input: PreviewAutomationUploadInput,
    send: SendCommand,
  ) {
    const files = yield* Effect.forEach(
      input.paths,
      (filePath) =>
        validateDesktopAutomationUploadPath({
          filePath,
          tabId,
          fileSystem,
          path,
          environment,
        }),
      { concurrency: 4 },
    );

    const uploaded = {
      fileCount: files.length,
      fileNames: files.map((filePath) => path.basename(filePath)),
    } satisfies PreviewAutomationUploadResult;
    const locator = automationLocator(input);
    // Without a target, fill the picker the page just opened for the agent:
    // that is the input it meant, and it may never have been in the document.
    const held = locator ? undefined : pendingFileChoosers.get(tabId);
    if (held) {
      pendingFileChoosers.delete(tabId);
      const now = yield* currentMillis;
      if (held.webContentsId === webContentsId && now - held.openedAt <= HELD_FILE_CHOOSER_TTL_MS) {
        const filled = yield* Effect.exit(
          send("DOM.setFileInputFiles", { files, backendNodeId: held.backendNodeId }),
        );
        if (Exit.isSuccess(filled)) return uploaded;
        // The page has dropped that input since; use its first file input.
      }
    }
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    const locatorJson = locator
      ? yield* encodeJson({ operation: "automationUpload.encodeLocator", tabId }, locator)
      : null;
    const elementExpression = locatorJson
      ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()`
      : `document.querySelector('input[type="file"]')`;
    const validation = yield* evaluateWithDebugger<
      | { ok: true }
      | { invalidSelector: true; message: string }
      | { notFileInput: true }
      | { notFound: true }
    >(
      tabId,
      send,
      `(() => {
          try {
            const element = ${elementExpression};
            if (!element) return { notFound: true };
            if (!(element instanceof HTMLInputElement) || element.type !== "file" || element.disabled) {
              return { notFileInput: true };
            }
            return { ok: true };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in validation) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "upload",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: validation.message.length,
        cause: validation,
      });
    }
    if ("notFound" in validation) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "upload",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("notFileInput" in validation) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }

    const rawTarget = (yield* send("Runtime.evaluate", {
      expression: elementExpression,
      awaitPromise: true,
      returnByValue: false,
      userGesture: false,
      ...(executionContextId === undefined ? {} : { contextId: executionContextId }),
    })) as CdpEvaluationResult;
    if (rawTarget.exceptionDetails || typeof rawTarget.result?.objectId !== "string") {
      const detail = previewAutomationEvaluationDetail(rawTarget.exceptionDetails ?? rawTarget);
      return yield* new PreviewAutomationEvaluationError({
        tabId,
        detailKind: detail.detailKind,
        detailLength: detail.detail?.length ?? 0,
        cause: rawTarget.exceptionDetails ?? rawTarget,
      });
    }
    yield* send("DOM.setFileInputFiles", {
      files,
      objectId: rawTarget.result.objectId,
    });
    // Whatever picker was held is answered now; a later upload without a
    // target must not land on it.
    pendingFileChoosers.delete(tabId);
    return uploaded;
  });

  const automationUpload = Effect.fn("PreviewManager.automationUpload")(function* (
    tabId: string,
    input: PreviewAutomationUploadInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "upload", (send) =>
      performAutomationUpload(tabId, wc.id, input, send),
    );
  });

  const performAutomationSelectOption = Effect.fn("PreviewManager.performAutomationSelectOption")(
    function* (tabId: string, input: PreviewAutomationSelectOptionInput, send: SendCommand) {
      const locator = automationLocator(input);
      const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
      const locatorJson = locator
        ? yield* encodeJson({ operation: "automationSelectOption.encodeLocator", tabId }, locator)
        : null;
      const elementExpression = locatorJson
        ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()`
        : `document.querySelector("select")`;
      const choiceJson = yield* encodeJson(
        { operation: "automationSelectOption.encodeChoice", tabId },
        { value: input.value, label: input.label, index: input.index },
      );
      // Resolve, match and commit in one page turn. Splitting them would let the
      // option list change between deciding and choosing.
      const outcome = yield* evaluateWithDebugger<
        | { ok: true; value: string; label: string; index: number }
        | { invalidSelector: true; message: string }
        | { notSelect: true }
        | { notFound: true }
        | { noSuchOption: true; available: ReadonlyArray<string> }
      >(
        tabId,
        send,
        `(() => {
          try {
            const element = ${elementExpression};
            if (!element) return { notFound: true };
            if (!(element instanceof HTMLSelectElement) || element.disabled) return { notSelect: true };
            const choice = ${choiceJson};
            const options = Array.from(element.options);
            const labelOf = (option) => (option.label || option.text || "").trim();
            let index = -1;
            if (choice.index !== undefined && choice.index !== null) {
              index = choice.index < options.length ? choice.index : -1;
            } else if (choice.value !== undefined && choice.value !== null) {
              index = options.findIndex((option) => option.value === choice.value);
            } else {
              index = options.findIndex((option) => labelOf(option) === String(choice.label).trim());
            }
            const option = index >= 0 ? options[index] : undefined;
            if (!option || option.disabled) {
              return { noSuchOption: true, available: options.map(labelOf).slice(0, 50) };
            }
            if (element.selectedIndex !== index) {
              element.selectedIndex = index;
              // What a real choice fires. Frameworks listen for one or both,
              // so a bare value assignment leaves their state stale.
              element.dispatchEvent(new Event("input", { bubbles: true }));
              element.dispatchEvent(new Event("change", { bubbles: true }));
            }
            return { ok: true, value: option.value, label: labelOf(option), index };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
        { returnByValue: true, contextId: executionContextId },
      );
      if ("invalidSelector" in outcome) {
        return yield* new PreviewAutomationInvalidSelectorError({
          operation: "selectOption",
          tabId,
          ...automationSelectorDiagnostics(input),
          reasonLength: outcome.message.length,
          cause: outcome,
        });
      }
      if ("notFound" in outcome) {
        return yield* new PreviewAutomationTargetNotFoundError({
          operation: "selectOption",
          tabId,
          ...automationSelectorDiagnostics(input),
        });
      }
      if ("notSelect" in outcome || "noSuchOption" in outcome) {
        return yield* new PreviewAutomationTargetNotEditableError({
          tabId,
          ...automationSelectorDiagnostics(input),
        });
      }
      return {
        value: outcome.value,
        label: outcome.label,
        index: outcome.index,
      } satisfies PreviewAutomationSelectOptionResult;
    },
  );

  const automationSelectOption = Effect.fn("PreviewManager.automationSelectOption")(function* (
    tabId: string,
    input: PreviewAutomationSelectOptionInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "selectOption", (send) =>
      performAutomationSelectOption(tabId, input, send),
    );
  });

  return {
    automationType,
    automationFillCredential,
    automationUpload,
    automationSelectOption,
  };
}
