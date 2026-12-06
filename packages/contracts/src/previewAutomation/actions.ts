import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  PREVIEW_VIEWPORT_MAX_AREA,
  PreviewContextMenuCommand,
  PreviewContextMenuTarget,
  PreviewPressKey,
  PreviewRenderedViewportSize,
  PreviewTabId,
  PreviewViewportPresetId,
  PreviewViewportSetting,
  PreviewViewportSize,
} from "../preview.ts";
import {
  BoundedUrl,
  LegacySelector,
  Locator,
  OptionalTimeoutMs,
  PreviewAutomationTabTargetFields,
  URL_GUIDANCE,
} from "./shared.ts";
import { PreviewAutomationStatus } from "./status.ts";

const PreviewAutomationOpenReuseArguments = Schema.Struct({
  tabId: PreviewTabId,
  url: BoundedUrl,
  open: Schema.optional(Schema.Boolean),
});

const PreviewAutomationOpenNewArguments = Schema.Struct({
  url: BoundedUrl,
  reuseExistingTab: Schema.Literal(false),
  open: Schema.optional(Schema.Boolean),
});

export const PreviewAutomationOpenTabMatch = Schema.Struct({
  tabId: PreviewTabId,
  url: BoundedUrl,
  title: Schema.String,
  loading: Schema.Boolean,
  activeForUser: Schema.Boolean,
  currentForAgent: Schema.Boolean,
  reuseCall: Schema.Struct({
    tool: Schema.Literal("preview_open"),
    arguments: PreviewAutomationOpenReuseArguments,
  }),
});
export type PreviewAutomationOpenTabMatch = typeof PreviewAutomationOpenTabMatch.Type;

const PreviewAutomationOpenSelectionRequired = Schema.Struct({
  outcome: Schema.Literal("selection-required"),
  requestedUrl: BoundedUrl,
  domain: TrimmedNonEmptyString,
  matchingTabs: Schema.Array(PreviewAutomationOpenTabMatch),
  newTabCall: Schema.Struct({
    tool: Schema.Literal("preview_open"),
    arguments: PreviewAutomationOpenNewArguments,
  }),
  message: Schema.String,
});

const PreviewAutomationOpenCreated = Schema.Struct({
  outcome: Schema.Literal("created"),
  tabId: PreviewTabId,
  status: PreviewAutomationStatus,
  message: Schema.String,
  cleanup: Schema.Struct({
    tool: Schema.Literal("preview_close"),
    arguments: Schema.Struct({ tabId: PreviewTabId }),
  }),
});

const PreviewAutomationOpenReused = Schema.Struct({
  outcome: Schema.Literal("reused"),
  tabId: PreviewTabId,
  status: PreviewAutomationStatus,
  message: Schema.String,
});

/**
 * Current hosts return an explicit lifecycle outcome. PreviewAutomationStatus
 * remains in the union so a newly updated server can still decode responses
 * from desktop hosts that predate tab lifecycle reporting.
 */
export const PreviewAutomationOpenResult = Schema.Union([
  PreviewAutomationOpenSelectionRequired,
  PreviewAutomationOpenCreated,
  PreviewAutomationOpenReused,
  PreviewAutomationStatus,
]);
export type PreviewAutomationOpenResult = typeof PreviewAutomationOpenResult.Type;

export const PreviewAutomationOpenInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  url: Schema.optional(BoundedUrl).annotate({
    description: `Optional initial page URL. ${URL_GUIDANCE} Omit to open a blank tab.`,
  }),
  open: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Whether to open the thread-bound inline preview for the human. Defaults to true; set false for background-only automation.",
    }),
  ),
  show: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Deprecated alias for open. Whether to reveal the thread-bound inline preview to the human.",
    }),
  ),
  reuseExistingTab: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Reuse tabId when supplied, otherwise this agent session's current tab. Defaults to true; set false to create a new tab.",
    }),
  ),
})
  .check(
    Schema.makeFilter(
      (input) =>
        !(input.tabId !== undefined && input.reuseExistingTab === false) ||
        "tabId cannot be combined with reuseExistingTab=false.",
    ),
  )
  .annotate({
    description:
      "Opens the collaborative browser for the current thread. Use preview_navigate afterward when readiness waiting matters.",
  });
export type PreviewAutomationOpenInput = typeof PreviewAutomationOpenInput.Type;

export const PreviewAutomationCloseInput = Schema.Struct({
  tabId: Schema.String.check(Schema.isTrimmed())
    .check(
      Schema.isNonEmpty({
        description:
          "Exact collaborative browser tab to close. It must belong to the current thread; any agent/provider in that thread may close it when it is stale or no longer needed.",
      }),
    )
    .check(Schema.isMaxLength(128)),
}).annotate({
  description: "Closes one explicitly identified collaborative browser tab.",
});
export type PreviewAutomationCloseInput = typeof PreviewAutomationCloseInput.Type;

export const PreviewAutomationCloseResult = Schema.Struct({
  closedTabId: PreviewTabId,
  /** The surviving active tab, including a blank replacement, or null. */
  tabId: Schema.NullOr(PreviewTabId),
  replacementCreated: Schema.Boolean,
  message: Schema.String,
});
export type PreviewAutomationCloseResult = typeof PreviewAutomationCloseResult.Type;

export const BrowserNavigationTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("url").annotate({
      description: "Selects direct URL navigation.",
    }),
    url: BoundedUrl.annotate({
      description: `Direct website URL. ${URL_GUIDANCE}`,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("environment-port").annotate({
      description: "Selects a dev-server port relative to the current execution environment.",
    }),
    port: Schema.Int.check(Schema.isGreaterThan(0))
      .check(Schema.isLessThan(65_536))
      .annotate({ description: "Dev-server TCP port inside the current environment." }),
    protocol: Schema.optional(
      Schema.Literals(["http", "https"]).annotate({
        description: "Dev-server protocol. Defaults to http.",
      }),
    ),
    path: Schema.optional(
      Schema.String.annotate({
        description: "Optional path, query, and fragment, for example /settings?tab=account.",
      }),
    ),
  }),
]);
export type BrowserNavigationTarget = typeof BrowserNavigationTarget.Type;

export const PreviewAutomationNavigateInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  url: Schema.optional(BoundedUrl).annotate({
    description: `Website URL. ${URL_GUIDANCE} Use this for public pages and directly reachable URLs.`,
  }),
  target: Schema.optional(
    BrowserNavigationTarget.annotate({
      description:
        "Environment-relative target. Prefer {kind:'environment-port',port:5173} for a dev server in the current environment.",
    }),
  ).annotate({
    description:
      "Environment-relative target. Prefer {kind:'environment-port',port:5173} for a dev server in the current environment.",
  }),
  readiness: Schema.optional(
    Schema.Literals(["load", "domContentLoaded", "none"]).annotate({
      description:
        "Readiness milestone before returning. 'load' waits for loading to stop (default), 'domContentLoaded' waits for an interactive document, and 'none' returns immediately.",
    }),
  ).annotate({
    description:
      "Readiness milestone before returning. 'load' is the default; use 'none' only when a later wait call will verify the page.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter(
      (input) =>
        Number(input.url !== undefined) + Number(input.target !== undefined) === 1 ||
        "Provide exactly one of url or target.",
    ),
  )
  .annotate({
    description:
      "Navigates the active browser tab. Provide exactly one of url or target; for most public pages use url.",
  });
export type PreviewAutomationNavigateInput = typeof PreviewAutomationNavigateInput.Type;

export const PreviewAutomationResizeInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  mode: Schema.Literals(["fill", "freeform", "preset"]).annotate({
    description:
      "Viewport mode: fill follows the preview panel, freeform uses exact independently resizable dimensions, and preset uses a named device size.",
  }),
  preset: Schema.optional(
    PreviewViewportPresetId.annotate({
      description: "Named viewport from Chrome DevTools' standard device catalog.",
    }),
  ).annotate({
    description: "Named device size. Required only when mode is preset.",
  }),
  width: Schema.optional(
    PreviewViewportSize.fields.width.annotate({
      description: "Freeform viewport width in CSS pixels. Required only in freeform mode.",
    }),
  ).annotate({
    description: "Freeform viewport width in CSS pixels. Required only in freeform mode.",
  }),
  height: Schema.optional(
    PreviewViewportSize.fields.height.annotate({
      description: "Freeform viewport height in CSS pixels. Required only in freeform mode.",
    }),
  ).annotate({
    description: "Freeform viewport height in CSS pixels. Required only in freeform mode.",
  }),
  orientation: Schema.optional(
    Schema.Literals(["portrait", "landscape"]).annotate({
      description:
        "Orientation for a fixed device preset. Defaults to the preset's native orientation.",
    }),
  ).annotate({
    description:
      "Orientation for a named device preset. It is not accepted in fill or freeform mode.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const hasPreset = input.preset !== undefined;
      const hasWidth = input.width !== undefined;
      const hasHeight = input.height !== undefined;
      if (hasWidth !== hasHeight) return "Custom dimensions require both width and height.";
      if (input.mode === "fill") {
        return !hasPreset && !hasWidth && input.orientation === undefined
          ? true
          : "Fill mode does not accept a preset, dimensions, or orientation.";
      }
      if (input.mode === "freeform") {
        if (!hasWidth || !hasHeight || hasPreset || input.orientation !== undefined) {
          return "Freeform mode requires width and height and does not accept a preset or orientation.";
        }
      } else if (!hasPreset || hasWidth || hasHeight) {
        return "Preset mode requires a preset and does not accept custom dimensions.";
      }
      if (hasWidth && hasHeight && input.width! * input.height! > PREVIEW_VIEWPORT_MAX_AREA) {
        return `Custom viewport area must not exceed ${PREVIEW_VIEWPORT_MAX_AREA} pixels.`;
      }
      return true;
    }),
  )
  .annotate({
    description:
      "Sets the active browser tab to fill-panel, independently resizable freeform, or named device-preset sizing.",
  });
export type PreviewAutomationResizeInput = typeof PreviewAutomationResizeInput.Type;

export const PreviewAutomationResizeResult = Schema.Struct({
  tabId: PreviewTabId,
  setting: PreviewViewportSetting,
  viewport: PreviewRenderedViewportSize,
});
export type PreviewAutomationResizeResult = typeof PreviewAutomationResizeResult.Type;

/** Mirrors DesktopPreviewColorScheme; declared here to keep this module free of ipc.ts imports. */
export const PreviewAutomationColorScheme = Schema.Literals(["system", "light", "dark"]);
export type PreviewAutomationColorScheme = typeof PreviewAutomationColorScheme.Type;

export const PreviewAutomationSetColorSchemeInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  colorScheme: PreviewAutomationColorScheme.annotate({
    description:
      "Emulated prefers-color-scheme for the page: light, dark, or system to follow the OS appearance.",
  }),
}).annotate({
  description:
    "Emulates prefers-color-scheme in the active browser tab without changing the OS or app theme.",
});
export type PreviewAutomationSetColorSchemeInput = typeof PreviewAutomationSetColorSchemeInput.Type;

export const PreviewAutomationSetColorSchemeResult = Schema.Struct({
  tabId: PreviewTabId,
  colorScheme: PreviewAutomationColorScheme,
});
export type PreviewAutomationSetColorSchemeResult =
  typeof PreviewAutomationSetColorSchemeResult.Type;

export const PreviewAutomationClickInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  selector: Schema.optional(LegacySelector).annotate({
    description:
      "Legacy CSS selector such as button[type='submit']. Prefer locator for resilient role/text targeting.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector, preferably role/text based, for example role=button[name='Send'] or text=Continue. Use snapshot first to inspect the page.",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative X coordinate in CSS pixels. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative Y coordinate in CSS pixels. Must be paired with x.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const selectorModes =
        Number(input.selector !== undefined) + Number(input.locator !== undefined);
      const hasX = input.x !== undefined;
      const hasY = input.y !== undefined;
      if (hasX !== hasY) return "Coordinates require both x and y.";
      const coordinateModes = hasX && hasY ? 1 : 0;
      return selectorModes + coordinateModes === 1 || "Provide exactly one click target.";
    }),
  )
  .annotate({
    description:
      "Clicks one target. Provide exactly one of locator, selector, or the x/y coordinate pair.",
  });
export type PreviewAutomationClickInput = typeof PreviewAutomationClickInput.Type;

/** One viewport CSS-pixel coordinate along a drag path. */
export const PreviewAutomationDragPoint = Schema.Struct({
  x: Schema.Finite.annotate({
    description: "Viewport-relative X coordinate in CSS pixels.",
  }),
  y: Schema.Finite.annotate({
    description: "Viewport-relative Y coordinate in CSS pixels.",
  }),
});
export type PreviewAutomationDragPoint = typeof PreviewAutomationDragPoint.Type;

/** Default interpolation steps inserted between consecutive path vertices. */
export const PREVIEW_AUTOMATION_DRAG_DEFAULT_STEPS = 8;

export const PreviewAutomationDragInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  from: Schema.optional(PreviewAutomationDragPoint).annotate({
    description:
      "Start point in viewport CSS pixels. Provide with to for a straight click-and-drag; omit when using path.",
  }),
  to: Schema.optional(PreviewAutomationDragPoint).annotate({
    description:
      "End point in viewport CSS pixels. Provide with from for a straight click-and-drag; omit when using path.",
  }),
  path: Schema.optional(
    Schema.Array(PreviewAutomationDragPoint).check(Schema.isMinLength(2)),
  ).annotate({
    description:
      "Ordered viewport CSS-pixel points for a freeform stroke, at least two. The button is pressed at the first point, dragged through the rest, and released at the last. Use instead of from/to.",
  }),
  steps: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThanOrEqualTo(64)).annotate({
      description:
        "Interpolated moves inserted between each pair of path vertices so canvases sample a continuous stroke. Defaults to 8; maximum 64.",
    }),
  ).annotate({
    description:
      "Interpolated moves inserted between each pair of path vertices so canvases sample a continuous stroke. Defaults to 8; maximum 64.",
  }),
  holdMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
      .check(Schema.isLessThanOrEqualTo(5_000))
      .annotate({
        description:
          "Pause in milliseconds to hold the button down at the final point before release. Defaults to 0; maximum 5000.",
      }),
  ).annotate({
    description:
      "Pause in milliseconds to hold the button down at the final point before release. Defaults to 0; maximum 5000.",
  }),
  button: Schema.optional(
    Schema.Literals(["left", "middle", "right"]).annotate({
      description: "Mouse button held during the drag. Defaults to left.",
    }),
  ).annotate({
    description: "Mouse button held during the drag. Defaults to left.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const hasFrom = input.from !== undefined;
      const hasTo = input.to !== undefined;
      const hasPath = input.path !== undefined;
      if (hasPath) {
        if (hasFrom || hasTo) return "Provide either from/to or path, not both.";
        return input.path!.length >= 2 || "path must contain at least two points.";
      }
      if (hasFrom !== hasTo) return "from and to must be provided together.";
      if (!hasFrom) return "Provide from and to, or a multi-point path.";
      return true;
    }),
  )
  .annotate({
    description:
      "Drags trusted pointer events across a path. Provide from and to for a straight drag, or path for a freeform stroke.",
  });
export type PreviewAutomationDragInput = typeof PreviewAutomationDragInput.Type;

/**
 * Remote-viewer context menu. With `x`/`y` it right-clicks the guest and
 * returns what Chromium would have put in its menu instead of popping a
 * native menu on the host, where nobody watching the mirror could see it.
 * With `command` it runs one of the menu's editing commands.
 */
export const PreviewAutomationContextMenuInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  command: Schema.optional(PreviewContextMenuCommand),
}).check(
  Schema.makeFilter((input) => {
    const hasPoint = input.x !== undefined && input.y !== undefined;
    if (input.command !== undefined) return !hasPoint || "Provide a point or a command, not both.";
    return hasPoint || "Provide x and y, or a command.";
  }),
);
export type PreviewAutomationContextMenuInput = typeof PreviewAutomationContextMenuInput.Type;

/** `menu` is null when the page handled the right-click itself (its own menu is in the frame). */
export const PreviewAutomationContextMenuResult = Schema.Struct({
  menu: Schema.NullOr(PreviewContextMenuTarget),
});
export type PreviewAutomationContextMenuResult = typeof PreviewAutomationContextMenuResult.Type;

export const PreviewAutomationTypeInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  text: Schema.String.annotate({ description: "Literal text to insert." }),
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for the input. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector for the input, for example role=textbox[name='Message'] or textarea[placeholder*='Message'].",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative X coordinate in CSS pixels. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative Y coordinate in CSS pixels. Must be paired with x.",
    }),
  ),
  clear: Schema.optional(
    Schema.Boolean.annotate({
      description: "Clear the existing input value before inserting text. Defaults to false.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const selectorModes =
        Number(input.selector !== undefined) + Number(input.locator !== undefined);
      const hasX = input.x !== undefined;
      const hasY = input.y !== undefined;
      if (hasX !== hasY) return "Coordinates require both x and y.";
      const coordinateModes = hasX && hasY ? 1 : 0;
      return selectorModes + coordinateModes <= 1 || "Provide at most one type target.";
    }),
  )
  .annotate({
    description:
      "Types into locator/selector, a coordinate-selected field, or the currently focused element when no target is provided.",
  });
export type PreviewAutomationTypeInput = typeof PreviewAutomationTypeInput.Type;

const LocalUploadPath = Schema.String.check(Schema.isTrimmed())
  .check(Schema.isNonEmpty({ description: "Absolute local path to an existing file." }))
  .check(Schema.isMaxLength(4096))
  .annotate({
    description:
      "Absolute path to a file on the browser host. The desktop validates that each path exists and is a regular file before exposing it to the page.",
  });

export const PreviewAutomationUploadInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  paths: Schema.Array(LocalUploadPath)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(20))
    .annotate({
      description: "One to twenty absolute local file paths to attach to the page file input.",
    }),
  selector: Schema.optional(LegacySelector).annotate({
    description:
      "Legacy CSS selector for an input[type=file]. Omit both selector and locator to use the first file input in the page.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright locator for an input[type=file]. Omit both selector and locator to use the first file input in the page.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter(
      (input) =>
        !(input.selector !== undefined && input.locator !== undefined) ||
        "Provide at most one of selector or locator.",
    ),
  )
  .annotate({
    description:
      "Assigns local files directly to a page file input without opening the operating-system picker.",
  });
export type PreviewAutomationUploadInput = typeof PreviewAutomationUploadInput.Type;

export const PreviewAutomationUploadResult = Schema.Struct({
  fileCount: Schema.Int.check(Schema.isGreaterThan(0)),
  fileNames: Schema.Array(Schema.String),
});
export type PreviewAutomationUploadResult = typeof PreviewAutomationUploadResult.Type;

/**
 * Choosing from a `<select>`.
 *
 * Choosing by value/label/index sets the selection and fires the page's own
 * `input` and `change` handlers in one step, without opening the list.
 */
export const PreviewAutomationSelectOptionInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for the <select>. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector for the <select>, for example role=combobox[name='Fruit'] or #country.",
  }),
  value: Schema.optional(
    Schema.String.check(Schema.isMaxLength(1024)).annotate({
      description: "Choose the option whose value attribute equals this.",
    }),
  ),
  label: Schema.optional(
    Schema.String.check(Schema.isMaxLength(1024)).annotate({
      description: "Choose the option whose visible text equals this.",
    }),
  ),
  index: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Choose the option at this zero-based position.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter(
      (input) =>
        !(input.selector !== undefined && input.locator !== undefined) ||
        "Provide at most one of selector or locator.",
    ),
  )
  .check(
    Schema.makeFilter(
      (input) =>
        [input.value, input.label, input.index].filter((choice) => choice !== undefined).length ===
          1 || "Provide exactly one of value, label, or index.",
    ),
  )
  .annotate({
    description:
      "Selects an option in a <select> and fires the page's change handlers, without opening the native dropdown.",
  });
export type PreviewAutomationSelectOptionInput = typeof PreviewAutomationSelectOptionInput.Type;

export const PreviewAutomationSelectOptionResult = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  index: Schema.Int,
});
export type PreviewAutomationSelectOptionResult = typeof PreviewAutomationSelectOptionResult.Type;

export const PreviewAutomationPressInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  key: PreviewPressKey.annotateKey({
    description:
      "Keyboard key name such as Enter, Escape, Tab, ArrowDown, Backspace, Space, or a single character.",
  }),
  modifiers: Schema.optional(
    Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"])).annotate({
      description: "Modifier keys held while pressing key.",
    }),
  ),
}).annotate({ description: "Presses one keyboard key in the active browser tab." });
export type PreviewAutomationPressInput = typeof PreviewAutomationPressInput.Type;

export const PreviewAutomationScrollInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  deltaX: Schema.optional(
    Schema.Finite.annotate({
      description: "Horizontal scroll delta in CSS pixels. Positive scrolls right. Defaults to 0.",
    }),
  ),
  deltaY: Schema.optional(
    Schema.Finite.annotate({
      description: "Vertical scroll delta in CSS pixels. Positive scrolls down. Defaults to 0.",
    }),
  ),
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for a scrollable container. Omit to scroll the viewport.",
  }),
  locator: Schema.optional(Locator).annotate({
    description: "Playwright selector for a scrollable container. Omit to scroll the viewport.",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description:
        "Viewport-relative X coordinate in CSS pixels. Scrolls whatever sits under the point, as a mouse wheel would. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description:
        "Viewport-relative Y coordinate in CSS pixels. Scrolls whatever sits under the point, as a mouse wheel would. Must be paired with x.",
    }),
  ),
})
  .check(
    Schema.makeFilter((input) => {
      const targets =
        Number(input.selector !== undefined) +
        Number(input.locator !== undefined) +
        Number(input.x !== undefined || input.y !== undefined);
      if (targets > 1) return "Provide at most one of selector, locator, or the x/y pair.";
      if ((input.x === undefined) !== (input.y === undefined)) {
        return "Coordinates require both x and y.";
      }
      return (
        input.deltaX !== undefined || input.deltaY !== undefined || "Provide deltaX or deltaY."
      );
    }),
  )
  .annotate({
    description:
      "Scrolls the viewport, a locator/selector container, or whatever sits under the x/y point. Provide deltaX, deltaY, or both.",
  });
export type PreviewAutomationScrollInput = typeof PreviewAutomationScrollInput.Type;

export const PreviewAutomationEvaluateInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  expression: Schema.String.check(Schema.isTrimmed())
    .check(
      Schema.isNonEmpty({
        description:
          "JavaScript expression evaluated in the page's main frame, for example document.title or (() => ({href: location.href}))().",
      }),
    )
    .check(Schema.isMaxLength(64_000))
    .annotateKey({
      description:
        "JavaScript expression evaluated in the page's main frame, for example document.title or (() => ({href: location.href}))().",
    }),
  awaitPromise: Schema.optional(
    Schema.Boolean.annotate({ description: "Await a returned Promise. Defaults to true." }),
  ),
  returnByValue: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Serialize and return the value instead of a remote object reference. Defaults to true.",
    }),
  ),
  saveTo: Schema.optional(
    Schema.String.check(Schema.isTrimmed())
      .check(Schema.isNonEmpty())
      .check(Schema.isMaxLength(4_096))
      .annotate({
        description:
          "Absolute path of a file to write the result to, instead of returning it. A data: URL (canvas.toDataURL(), or a Blob read with FileReader) is written as its decoded bytes, any other string as text, anything else as JSON. Up to 32 MB, in the chat's project folder, its agent folder, or the temp folder; missing folders are created and an existing file is replaced.",
      }),
  ),
}).annotate({
  description:
    "Evaluates JavaScript in the page. Prefer snapshot and semantic actions; use evaluate for inspection or unsupported interactions.",
});

/** The largest result `preview_evaluate` writes to a file with `saveTo`. */
export const PREVIEW_EVALUATE_SAVE_MAX_BYTES = 32 * 1024 * 1024;
export type PreviewAutomationEvaluateInput = typeof PreviewAutomationEvaluateInput.Type;

export const PreviewAutomationWaitForInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector that must match an element. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector that must match an element, for example role=button[name='Send'].",
  }),
  text: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Case-sensitive substring that must appear in visible document text.",
    }),
  ).annotate({
    description: "Case-sensitive substring that must appear in visible document text.",
  }),
  urlIncludes: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Substring that must appear in the current absolute URL.",
    }),
  ).annotate({ description: "Substring that must appear in the current absolute URL." }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      if (input.selector !== undefined && input.locator !== undefined) {
        return "Provide at most one of selector or locator.";
      }
      return (
        input.selector !== undefined ||
        input.locator !== undefined ||
        input.text !== undefined ||
        input.urlIncludes !== undefined ||
        "Provide at least one wait condition."
      );
    }),
  )
  .annotate({
    description:
      "Waits until all provided conditions match. Use after click/type when the page changes asynchronously.",
  });
export type PreviewAutomationWaitForInput = typeof PreviewAutomationWaitForInput.Type;
