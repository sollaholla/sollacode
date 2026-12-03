import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

export function ComposerTabThumbnail(props: {
  environmentId: EnvironmentId;
  threadId: string;
  tabId: string;
}) {
  const { environmentId, threadId, tabId } = props;
  const capture = useAtomCommand(previewEnvironment.remoteSnapshot, { reportFailure: false });
  const [picture, setPicture] = useState<string | null>();
  useEffect(() => {
    let current = true;
    // Quick passes over the results should not send a capture for each row.
    const timer = window.setTimeout(() => {
      void capture({
        environmentId,
        input: { threadId: ThreadId.make(threadId), tabId, thumbnail: true },
      }).then(
        (result) => {
          if (!current) return;
          setPicture(
            result._tag === "Success" && "screenshot" in result.value
              ? `data:image/jpeg;base64,${result.value.screenshot.data}`
              : null,
          );
        },
        () => {
          if (current) setPicture(null);
        },
      );
    }, 180);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [capture, environmentId, tabId, threadId]);

  return (
    <div className="dropdown-glass flex size-full items-center justify-center overflow-hidden rounded-xl p-2 shadow-lg">
      {picture ? (
        <img
          src={picture}
          alt="Current browser tab"
          className="size-full rounded-md object-contain"
          draggable={false}
        />
      ) : (
        <span role="status" className="text-xs text-muted-foreground">
          {picture === null ? "Tab preview unavailable" : "Loading tab preview…"}
        </span>
      )}
    </div>
  );
}
