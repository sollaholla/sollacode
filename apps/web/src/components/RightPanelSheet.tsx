import { type ReactNode, useEffect, useRef } from "react";

import { RIGHT_PANEL_SHEET_CLASS_NAME } from "../rightPanelLayout";
import { useOptionalSidebar } from "./ui/sidebar";
import { Sheet, SheetPopup, SheetTitle } from "./ui/sheet";

export function RightPanelSheet(props: {
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const sidebar = useOptionalSidebar();
  const openMobile = sidebar?.openMobile ?? false;
  const prevOpenMobileRef = useRef(openMobile);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  // Never stack two full-screen mobile sheets: opening the navigation drawer
  // dismisses the workspace panel sheet first.
  useEffect(() => {
    const openedSidebar = !prevOpenMobileRef.current && openMobile;
    prevOpenMobileRef.current = openMobile;
    if (openedSidebar && props.open) {
      onCloseRef.current();
    }
  }, [openMobile, props.open]);

  return (
    <Sheet
      open={props.open}
      onOpenChange={(open) => {
        if (!open) {
          props.onClose();
        }
      }}
    >
      <SheetPopup
        ref={popupRef}
        aria-label="Workspace panel"
        // Keyboard opens keep the default (the first tab). Anything else, such
        // as arriving from a notification, focuses the sheet itself: focus
        // stays inside it without lighting up the first tab and its tooltip.
        initialFocus={(openType) => (openType === "keyboard" ? true : popupRef.current)}
        side="right"
        showCloseButton={false}
        className={RIGHT_PANEL_SHEET_CLASS_NAME}
      >
        <SheetTitle className="sr-only">Workspace panel</SheetTitle>
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
