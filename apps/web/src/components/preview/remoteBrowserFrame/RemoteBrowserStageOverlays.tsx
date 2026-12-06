import type { RemoteClickMarker } from "@t3tools/client-runtime/preview/click-feedback";
import type { PreviewAgentControl } from "@t3tools/contracts";
import type { CSSProperties, ReactNode } from "react";

import { RemoteAgentCursor } from "../RemoteAgentCursor";
import { RemoteClickMarkers } from "../RemoteClickMarkers";
import { RemoteSavedLoginPrompt } from "../RemoteSavedLoginPrompt";
import type { RemoteBrowserDispatchInput, RemoteFrameView } from "./remoteBrowserTypes";

export interface RemoteBrowserStageOverlaysProps {
  readonly view: RemoteFrameView | null;
  readonly agentControl: PreviewAgentControl;
  readonly inputBlocked: boolean;
  readonly zoomStyle: CSSProperties | undefined;
  readonly clickMarkers: readonly RemoteClickMarker[];
  readonly pageOverlay: ReactNode;
  readonly dispatchInput: RemoteBrowserDispatchInput;
}

/**
 * Renders overlays aligned with the mirrored browser picture: waiting state,
 * agent cursor, click markers, download approvals, saved logins, and page overlay.
 */
export function RemoteBrowserStageOverlays(props: RemoteBrowserStageOverlaysProps) {
  const { view, agentControl, inputBlocked, zoomStyle, clickMarkers, pageOverlay, dispatchInput } =
    props;

  if (view === null) {
    return (
      <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-sm text-white/70">
        Waiting for the browser page…
      </div>
    );
  }

  return (
    <>
      <RemoteAgentCursor
        pointer={view.agentPointer}
        frame={view}
        // Waiting for the user means no agent is driving: the cursor dims.
        controller={agentControl === "agent" ? "agent" : "none"}
        style={zoomStyle}
      />
      <RemoteClickMarkers markers={clickMarkers} frame={view} style={zoomStyle} />
      {Boolean(view.pendingDownloadApprovals?.length) ||
      (!inputBlocked && Boolean(view.savedLogins?.length)) ? (
        <div className="absolute inset-x-3 top-3 z-50 space-y-2">
          {view.pendingDownloadApprovals?.map((approval) => (
            <div
              key={approval.id}
              className="rounded-lg border border-amber-500/40 bg-amber-950/90 px-3 py-2 text-xs text-amber-100"
            >
              <p className="font-medium">Allow download from {approval.domain}?</p>
              <p className="mt-0.5 break-all text-amber-200/80">{approval.fileName}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {(
                  [
                    ["Allow always", "allow-domain"],
                    ["Allow once", "allow-once"],
                    ["Deny", "deny"],
                  ] as const
                ).map(([label, decision]) => (
                  <button
                    key={decision}
                    type="button"
                    className="rounded-md border border-amber-400/40 px-2 py-1 font-medium text-amber-50"
                    onClick={() => {
                      void dispatchInput({
                        kind: "answerDownloadApproval",
                        approvalId: approval.id,
                        decision,
                      });
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {!inputBlocked && view.savedLogins?.length ? (
            <RemoteSavedLoginPrompt
              logins={view.savedLogins}
              onFill={(promptId) => void dispatchInput({ kind: "fillSavedLogin", promptId })}
            />
          ) : null}
        </div>
      ) : null}
      {pageOverlay}
    </>
  );
}
