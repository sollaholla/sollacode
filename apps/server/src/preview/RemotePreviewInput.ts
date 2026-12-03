import {
  PREVIEW_CONTEXT_MENU_SELECTION_MAX_CHARS,
  PreviewAutomationViewportUnavailableError,
  ProviderInstanceId,
  type AuthSessionId,
  type EnvironmentId,
  type PreviewAutomationContextMenuResult,
  type PreviewAutomationOperation,
  type PreviewAutomationStatus,
  type PreviewRemoteInputInput,
  type PreviewRemoteInputResult,
  type PreviewRenderedViewportSize,
} from "@t3tools/contracts";
import { normalizePreviewPressKey } from "@t3tools/shared/preview";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";

type RemotePreviewInvoker = Pick<
  PreviewAutomationBroker.PreviewAutomationBroker["Service"],
  "invoke"
>;

const STATUS_TIMEOUT_MS = 10_000;
const ACTION_TIMEOUT_MS = 15_000;

/**
 * What the viewer's Copy button copies: the selection in the focused field, or
 * else the page's. A password field gives nothing, as the browser's own copy
 * would, and the text is cut short in the page so a select-all on a long page
 * cannot overrun the result limit. Fixed here; the client only names the action.
 */
export const READ_SELECTION_EXPRESSION = `(() => {
  const max = ${PREVIEW_CONTEXT_MENU_SELECTION_MAX_CHARS};
  let focused = document.activeElement;
  for (let depth = 0; depth < 16 && focused && focused.shadowRoot && focused.shadowRoot.activeElement; depth++) {
    focused = focused.shadowRoot.activeElement;
  }
  if (focused instanceof HTMLInputElement && focused.type === "password") return "";
  if (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement) {
    const start = focused.selectionStart;
    const end = focused.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return focused.value.slice(start, end).slice(0, max);
    }
  }
  return String(window.getSelection() ?? "").slice(0, max);
})()`;

export function dispatchRemotePreviewInput(input: {
  readonly broker: RemotePreviewInvoker;
  readonly environmentId: EnvironmentId;
  readonly sessionId: AuthSessionId;
  readonly request: PreviewRemoteInputInput;
  readonly issuedAt: number;
}): Effect.Effect<PreviewRemoteInputResult, import("@t3tools/contracts").PreviewAutomationError> {
  const invoke = <A>(
    operation: PreviewAutomationOperation,
    operationInput: unknown,
    timeoutMs: number,
  ) =>
    input.broker.invoke<A>({
      scope: {
        environmentId: input.environmentId,
        threadId: input.request.threadId,
        providerSessionId: `mobile-browser:${input.sessionId}:${input.request.threadId}`,
        providerInstanceId: ProviderInstanceId.make("mobileBrowser"),
        capabilities: new Set(["preview"]),
        issuedAt: input.issuedAt,
      },
      operation,
      input: operationInput,
      tabId: input.request.tabId,
      timeoutMs,
    });

  // Coordinate actions arrive as frame fractions; the guest's CSS viewport is
  // measured on the host at dispatch time so a desktop panel resize between
  // frame and tap cannot skew the mapping (fractions are scale-invariant).
  const measuredViewport = Effect.gen(function* () {
    const status = yield* invoke<PreviewAutomationStatus>("status", {}, STATUS_TIMEOUT_MS);
    if (status.viewport === undefined) {
      return yield* Effect.fail(
        new PreviewAutomationViewportUnavailableError({
          environmentId: input.environmentId,
          threadId: input.request.threadId,
          tabId: input.request.tabId,
          reason: "The tab has not reported a rendered page size yet.",
        }),
      );
    }
    return status.viewport;
  });

  const toCss = (
    viewport: PreviewRenderedViewportSize,
    point: { readonly x: number; readonly y: number },
  ) => ({
    // Fractions include 1 so a touch on the visible bottom/right edge survives
    // validation. CSS coordinates equal to innerWidth/innerHeight sit just
    // outside the final pixel, so keep that endpoint half a pixel in bounds.
    x: Math.min(point.x * viewport.width, Math.max(0, viewport.width - 0.5)),
    y: Math.min(point.y * viewport.height, Math.max(0, viewport.height - 0.5)),
  });

  const action = input.request.action;
  const dispatch = Effect.gen(function* () {
    switch (action.kind) {
      case "click": {
        const viewport = yield* measuredViewport;
        yield* invoke("click", toCss(viewport, action.position), ACTION_TIMEOUT_MS);
        return {};
      }
      case "drag": {
        const viewport = yield* measuredViewport;
        yield* invoke(
          "drag",
          {
            from: toCss(viewport, action.from),
            to: toCss(viewport, action.to),
            ...(action.button === undefined ? {} : { button: action.button }),
            ...(action.holdMs === undefined ? {} : { holdMs: action.holdMs }),
          },
          ACTION_TIMEOUT_MS,
        );
        return {};
      }
      case "contextMenu": {
        const viewport = yield* measuredViewport;
        const result = yield* invoke<PreviewAutomationContextMenuResult>(
          "contextMenu",
          toCss(viewport, action.position),
          ACTION_TIMEOUT_MS,
        );
        return { contextMenu: result.menu };
      }
      case "editCommand": {
        yield* invoke("contextMenu", { command: action.command }, ACTION_TIMEOUT_MS);
        return {};
      }
      case "scroll": {
        const viewport = yield* measuredViewport;
        yield* invoke(
          "scroll",
          {
            deltaX: action.deltaX * viewport.width,
            deltaY: action.deltaY * viewport.height,
            // A wheel at the finger scrolls the panel under it; web apps rarely
            // scroll the window itself.
            ...(action.position === undefined ? {} : toCss(viewport, action.position)),
          },
          ACTION_TIMEOUT_MS,
        );
        return {};
      }
      case "type": {
        const position = action.position;
        if (position === undefined) {
          yield* invoke("type", { text: action.text }, ACTION_TIMEOUT_MS);
          return {};
        }
        // Re-hit-test the field in the same trusted input turn as the keys.
        // The page may replace the focused node between the phone tap and the
        // user's text submission; a coordinate survives that DOM churn.
        const viewport = yield* measuredViewport;
        yield* invoke(
          "type",
          { text: action.text, ...toCss(viewport, position) },
          ACTION_TIMEOUT_MS,
        );
        return {};
      }
      case "press": {
        yield* invoke("press", { key: normalizePreviewPressKey(action.key) }, ACTION_TIMEOUT_MS);
        return {};
      }
      case "answerDownloadApproval": {
        // No viewport round-trip: this answers a card the host is already
        // holding, so it needs neither coordinates nor a measured surface.
        yield* invoke(
          "answerDownloadApproval",
          { approvalId: action.approvalId, decision: action.decision },
          ACTION_TIMEOUT_MS,
        );
        return {};
      }
      case "fillSavedLogin": {
        yield* invoke("fillSavedLogin", { promptId: action.promptId }, ACTION_TIMEOUT_MS);
        return {};
      }
      case "history": {
        // The automation surface has no history operations; the host's
        // evaluate op runs in the page's main frame, which is exactly where
        // back/forward/reload belong. The expressions are fixed here — the
        // client only ever picks one of three names.
        const expression =
          action.action === "back"
            ? "history.back()"
            : action.action === "forward"
              ? "history.forward()"
              : "location.reload()";
        yield* invoke("evaluate", { expression }, ACTION_TIMEOUT_MS);
        return {};
      }
      case "navigate": {
        yield* invoke("navigate", { url: action.url }, ACTION_TIMEOUT_MS);
        return {};
      }
      case "readSelection": {
        const value = yield* invoke<unknown>(
          "evaluate",
          { expression: READ_SELECTION_EXPRESSION },
          ACTION_TIMEOUT_MS,
        );
        // The page answers, and a page can redefine anything it calls.
        return {
          selectionText:
            typeof value === "string"
              ? value.slice(0, PREVIEW_CONTEXT_MENU_SELECTION_MAX_CHARS)
              : "",
        };
      }
    }
  });

  return dispatch.pipe(
    Effect.map((extra) => ({
      ...extra,
      deliveredAt: DateTime.formatIso(DateTime.makeUnsafe(input.issuedAt)),
    })),
  );
}
