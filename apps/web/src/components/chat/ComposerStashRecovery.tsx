import { BookmarkIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import type { PromptStashEntry } from "../../promptStashStore";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

export function ComposerStashRecovery({
  entries,
  onRestore,
  onDelete,
}: {
  entries: ReadonlyArray<PromptStashEntry>;
  onRestore: (entry: PromptStashEntry) => void;
  onDelete: (entry: PromptStashEntry) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="absolute -top-3 right-4 z-10 inline-flex cursor-pointer items-center gap-1.5 rounded-full border bg-popover px-2.5 py-0.5 text-xs text-muted-foreground shadow-sm hover:text-foreground">
        <BookmarkIcon className="size-3" aria-hidden="true" />
        Saved prompts ({entries.length})
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" className="w-80">
        <div className="mb-2 flex items-center justify-between gap-2">
          <PopoverTitle className="text-sm">Previously stashed prompts</PopoverTitle>
          <PopoverClose
            render={<Button variant="ghost" size="icon-xs" aria-label="Close saved prompts" />}
          >
            <XIcon />
          </PopoverClose>
        </div>
        <ul className="space-y-1">
          {entries.map((entry) => (
            <li key={entry.id} className="flex items-center gap-1">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
                onClick={() => {
                  setOpen(false);
                  onRestore(entry);
                }}
              >
                <span className="min-w-0 truncate">
                  {entry.prompt.trim() ||
                    entry.attachments.map((attachment) => attachment.name).join(", ") ||
                    "Empty prompt"}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatRelativeTimeLabel(entry.createdAt)}
                </span>
              </button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Delete saved prompt"
                onClick={() => onDelete(entry)}
              >
                <Trash2Icon />
              </Button>
            </li>
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}
