import { createRoot } from "react-dom/client";
import "../src/index.css";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../src/components/ui/sheet";

createRoot(document.getElementById("root")!).render(
  <Sheet
    defaultOpen
    onOpenChange={(open, details) => {
      if (!open) {
        document.title =
          details.reason === "close-press" && details.event.isTrusted
            ? "Sheet dismissed"
            : "Unexpected dismissal";
      }
    }}
  >
    <SheetContent>
      <SheetHeader>
        <SheetTitle>Window caption check</SheetTitle>
        <SheetDescription>Close the sheet with its X. Leave the window open.</SheetDescription>
      </SheetHeader>
    </SheetContent>
  </Sheet>,
);
