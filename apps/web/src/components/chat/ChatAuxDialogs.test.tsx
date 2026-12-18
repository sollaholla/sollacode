// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../artifacts/ThreadArtifactBulkDelete", () => ({
  ThreadArtifactBulkDeleteDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="bulk-delete-open" /> : null,
}));

vi.mock("../artifacts/ThreadArtifactRequestDialog", () => ({
  ThreadArtifactRequestDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="request-artifact-open" /> : null,
}));

vi.mock("./DeleteMessageDialog", () => ({
  DeleteMessageDialog: ({ messageId }: { messageId: MessageId | null }) =>
    messageId ? <div data-testid="delete-message-open">{messageId}</div> : null,
}));

vi.mock("./ExpandedImageDialog", () => ({
  ExpandedImageDialog: ({ preview }: { preview: { images: Array<{ name: string }> } }) => (
    <div data-testid="expanded-image-open">{preview.images[0]?.name}</div>
  ),
}));

import { ChatAuxDialogs, type ChatAuxDialogsHandle } from "./ChatAuxDialogs";

describe("ChatAuxDialogs render isolation", () => {
  it("opens and closes auxiliary modals without re-rendering the parent host", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    let parentRenders = 0;
    let handleRef: ChatAuxDialogsHandle | null = null;
    const envId = EnvironmentId.make("env-local");
    const threadId = ThreadId.make("thread-1");

    function Host() {
      parentRenders += 1;
      const dialogsRef = useRef<ChatAuxDialogsHandle | null>(null);
      return (
        <div
          ref={() => {
            handleRef = dialogsRef.current;
          }}
        >
          <ChatAuxDialogs
            dialogsRef={dialogsRef}
            activeThreadKey={`${envId}:${threadId}`}
            activeThreadRef={{ environmentId: envId, threadId }}
            activeThreadEnvironmentId={envId}
            activeThreadId={threadId}
            isServerThread
            isPhonePortraitViewport={false}
            branchRestoreTargetName="main"
            onConfirmBranchRestore={() => undefined}
            onApplyImageMarkup={async () => undefined}
            onArtifactRequested={() => undefined}
          />
        </div>
      );
    }

    act(() => {
      root.render(<Host />);
    });
    expect(parentRenders).toBe(1);
    expect(handleRef).not.toBeNull();

    act(() => {
      handleRef?.openDeleteMessage(MessageId.make("msg-42"));
      handleRef?.openBulkDeleteArtifacts();
      handleRef?.openRequestArtifact();
      handleRef?.openExpandedImage({
        images: [{ src: "https://example.test/a.png", name: "preview.png" }],
        index: 0,
      });
    });

    expect(parentRenders).toBe(1);
    expect(container.querySelector('[data-testid="delete-message-open"]')?.textContent).toBe(
      "msg-42",
    );
    expect(container.querySelector('[data-testid="bulk-delete-open"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="request-artifact-open"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="expanded-image-open"]')).not.toBeNull();

    act(() => {
      handleRef?.closeExpandedImage();
    });
    expect(parentRenders).toBe(1);
    expect(container.querySelector('[data-testid="expanded-image-open"]')).toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
