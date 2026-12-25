import { useNavigate } from "@tanstack/react-router";
import { FileDiffIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { markClaudeAccountFilesSeen, readSeenClaudeAccountFiles } from "../claudeAccountFilesSeen";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import {
  type ClaudeAccountFilesNotice,
  collectClaudeAccountFilesNotices,
  separateAccountFilesText,
} from "./ClaudeAccountFilesNotification.logic";
import { RedactedInlineText } from "./settings/RedactedSensitiveText";
import { stackedThreadToast, toastManager } from "./ui/toast";

/**
 * Tells the person once per device when a Claude login keeps its own version
 * of a shared file. The line on the login itself stays until that is resolved.
 */
export function ClaudeAccountFilesNotificationHost() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  // Also covers a browser that refuses to store what was shown.
  const shownKeysRef = useRef(new Set<string>());
  const openToastsRef = useRef(new Map<string, Array<ReturnType<typeof toastManager.add>>>());

  useEffect(() => {
    const show = (notice: ClaudeAccountFilesNotice) => {
      const unseen = notice.files.filter((entry) => !shownKeysRef.current.has(entry.key));
      if (unseen.length === 0) return;
      const seen = readSeenClaudeAccountFiles();
      const files = unseen.filter((entry) => !seen.has(entry.key));
      for (const entry of unseen) shownKeysRef.current.add(entry.key);
      if (files.length === 0) return;
      // Saved when shown, not when closed, so an ignored notice doesn't return
      // on every start.
      markClaudeAccountFilesSeen(files.map((entry) => entry.key));

      let toastId: ReturnType<typeof toastManager.add> | undefined;
      const openSettings = () => {
        if (toastId !== undefined) toastManager.close(toastId);
        void navigate({ to: "/settings/providers" });
      };
      toastId = toastManager.add(
        stackedThreadToast({
          type: "info",
          title: (
            <>
              <RedactedInlineText text={notice.loginName} />
              {notice.computerName === null ? null : (
                <>
                  {" on "}
                  <RedactedInlineText text={notice.computerName} />
                </>
              )}
            </>
          ),
          description: separateAccountFilesText(files),
          timeout: 0,
          // Settings covers the logins of this app's own computer only.
          ...(notice.computerName === null
            ? {
                actionProps: { children: "Open settings", onClick: openSettings },
                actionVariant: "outline" as const,
              }
            : {}),
          data: {
            hideCopyButton: true,
            leadingIcon: <FileDiffIcon aria-hidden="true" className="size-4" />,
          },
        }),
      );
      const open = openToastsRef.current.get(notice.loginKey) ?? [];
      openToastsRef.current.set(notice.loginKey, [...open, toastId]);
    };

    for (const notice of collectClaudeAccountFilesNotices(environments, primaryEnvironmentId)) {
      if (notice.files.length > 0) {
        show(notice);
        continue;
      }
      for (const toastId of openToastsRef.current.get(notice.loginKey) ?? []) {
        toastManager.close(toastId);
      }
      openToastsRef.current.delete(notice.loginKey);
    }
  }, [environments, navigate, primaryEnvironmentId]);

  return null;
}
