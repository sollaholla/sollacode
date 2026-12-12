const DIALOG_BACKDROP_CLASS =
  "dialog-backdrop fixed inset-0 z-50 [-webkit-app-region:no-drag] transition-opacity duration-200 motion-reduce:transition-none data-closed:pointer-events-none data-ending-style:pointer-events-none data-ending-style:opacity-0 data-starting-style:opacity-0";

const DIALOG_POPUP_CLASS =
  "dialog-glass -translate-y-[calc(1.25rem*var(--nested-dialogs))] relative flex min-h-0 w-full min-w-0 scale-[calc(1-0.1*var(--nested-dialogs))] flex-col rounded-2xl border opacity-[calc(1-0.1*var(--nested-dialogs))] outline-none [-webkit-app-region:no-drag] transition-[scale,opacity,translate] duration-200 ease-out motion-reduce:transition-none data-nested:data-ending-style:translate-y-8 data-nested:data-starting-style:translate-y-8 data-nested-dialog-open:origin-top data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0";

// Only the part of the screen inset that still intersects this viewport needs padding.
const DIALOG_VIEWPORT_CLASS =
  "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [--dialog-bottom-safe-area:max(0px,calc(env(safe-area-inset-bottom,0px)-var(--overlay-bottom-offset,0px)))] max-md:pb-[calc(1rem+var(--dialog-bottom-safe-area))]";

const DIALOG_MOBILE_SHEET_VIEWPORT_CLASS =
  "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12 max-sm:pb-0";

const DIALOG_MOBILE_SHEET_CLASS =
  "max-sm:max-w-none max-sm:rounded-none max-sm:border-x-0 max-sm:border-t max-sm:border-b-0 max-sm:pb-(--dialog-bottom-safe-area) max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4";

const DIALOG_FOOTER_ACTIONS_CLASS =
  "[&>button]:max-w-full [&>button]:wrap-anywhere [&>button]:whitespace-normal [&>button]:h-auto [&>button]:min-h-8";

export {
  DIALOG_FOOTER_ACTIONS_CLASS,
  DIALOG_BACKDROP_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_MOBILE_SHEET_VIEWPORT_CLASS,
  DIALOG_POPUP_CLASS,
  DIALOG_VIEWPORT_CLASS,
};
