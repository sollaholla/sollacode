import {
  chatHistoryCleanupConfirmation,
  describeChatHistoryPreview,
  describeChatHistoryResult,
  parseChatHistoryDays,
} from "@t3tools/client-runtime/state/databaseStorage";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ChatHistoryCleanupPreview, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { confirmInApp } from "../ui/appConfirm";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";

export function ChatHistoryCleanupRow({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const previewCleanup = useAtomCommand(serverEnvironment.previewChatHistoryCleanup, {
    reportFailure: false,
  });
  const deleteHistory = useAtomCommand(serverEnvironment.deleteChatHistory, {
    reportFailure: false,
  });
  const [daysText, setDaysText] = useState("30");
  const [preview, setPreview] = useState<ChatHistoryCleanupPreview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "delete" | null>(null);
  const days = parseChatHistoryDays(daysText);

  const runPreview = async () => {
    if (days === null || busy !== null) return;
    setPreview(null);
    setNotice(null);
    setBusy("preview");
    try {
      const result = await previewCleanup({ environmentId, input: { days } });
      if (result._tag === "Success") {
        setPreview(result.value);
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setNotice(
          error instanceof Error ? error.message : "The cleanup preview could not be loaded.",
        );
      }
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async () => {
    if (preview === null || preview.chatCount === 0 || busy !== null) return;
    setBusy("delete");
    try {
      if (
        !(await confirmInApp(chatHistoryCleanupConfirmation(preview), {
          confirmLabel: "Delete chats",
        }))
      ) {
        return;
      }
      setPreview(null);
      const result = await deleteHistory({
        environmentId,
        input: { previewId: preview.previewId },
      });
      if (result._tag === "Success") {
        setNotice(describeChatHistoryResult(result.value));
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setNotice(
          error instanceof Error
            ? error.message
            : "Could not confirm which chats were deleted. Preview again to see what remains.",
        );
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsRow
      id="setting-chat-history-cleanup"
      title="Chat history"
      description="Delete inactive chats by their last activity. Chats with active work, saved artifacts, or dependent side chats are kept."
      status={
        <div className="space-y-1.5">
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void runPreview();
            }}
          >
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Older than
              <Input
                aria-label="Chat history age in days"
                className="h-7 w-16"
                inputMode="numeric"
                value={daysText}
                maxLength={4}
                disabled={busy !== null}
                onChange={(event) => {
                  setDaysText(event.target.value);
                  setPreview(null);
                  setNotice(null);
                }}
              />
              days
            </label>
            <Button
              type="submit"
              size="xs"
              variant="outline"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              disabled={days === null || busy !== null}
            >
              {busy === "preview" ? "Estimating…" : "Preview cleanup"}
            </Button>
            {preview !== null && preview.chatCount > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="destructive"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={busy !== null}
                onClick={() => void confirmDelete()}
              >
                Delete chats…
              </Button>
            ) : null}
          </form>
          <div role="status">
            {preview === null ? notice : describeChatHistoryPreview(preview)}
            {busy === "delete" && preview === null ? "Deleting chats…" : null}
          </div>
        </div>
      }
    />
  );
}
