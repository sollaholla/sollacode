// @vitest-environment happy-dom

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to?: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={typeof to === "string" ? to : "/vibe"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("../GitActionsControl", () => ({ default: () => <span data-git-actions /> }));
vi.mock("../ProjectScriptsControl", () => ({
  ProjectScriptsControlForProject: () => <span data-project-scripts />,
}));
vi.mock("./HostVitalsChip", () => ({ HostVitalsChip: () => null }));
vi.mock("./OpenInPicker", () => ({ OpenInPicker: () => <span data-open-in /> }));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../remoteControl/RemoteConnectionControl", () => ({
  RemoteConnectionControl: () => null,
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));

import { ChatHeader } from "./ChatHeader";

const header = (projectReadOnly: boolean) =>
  renderToStaticMarkup(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("env-1")}
      activeThreadId={ThreadId.make("thread-1")}
      activeThreadTitle="Free up storage space"
      activeProjectName="Storage cleanup"
      projectReadOnly={projectReadOnly}
      activeProjectCwd="/Users/me/.solla-code/maintenance/storage-cleanup"
      openInCwd={null}
      activeProjectScripts={[]}
      preferredScriptId={null}
      keybindings={[]}
      availableEditors={[]}
      rightPanelOpen={false}
      gitCwd={null}
      onNewThreadInProject={vi.fn()}
      onRunProjectScript={vi.fn()}
      onAddProjectScript={vi.fn()}
      onUpdateProjectScript={vi.fn()}
      onDeleteProjectScript={vi.fn()}
    />,
  );

describe("ChatHeader", () => {
  it("shows Solla Code's own workspace by name, with nothing to start or run there", () => {
    const markup = header(true);
    expect(markup).toContain("Storage cleanup");
    expect(markup).toContain("Free up storage space");
    expect(markup).not.toContain("New thread in Storage cleanup");
    expect(markup).not.toContain("data-project-scripts");
    expect(markup).not.toContain("data-git-actions");
  });

  it("offers a new thread, scripts and git in a person's project", () => {
    const markup = header(false);
    expect(markup).toContain("New thread in Storage cleanup");
    expect(markup).toContain(
      '<div class="inline-flex"><span data-project-scripts="true"></span></div>',
    );
    expect(markup).toContain("data-git-actions");
  });

  it("surfaces a direct Vibe workflow badge link and hides scripts/git on read-only Vibe review chats", () => {
    const markup = renderToStaticMarkup(
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("env-1")}
        activeThreadId={ThreadId.make("vibe-review:item-1")}
        activeProjectId={ProjectId.make("proj-1")}
        activeThreadTitle="Review mobile declutter"
        activeProjectName="Acme App"
        projectReadOnly={false}
        activeProjectCwd="/Users/me/acme"
        openInCwd={null}
        activeProjectScripts={[]}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        rightPanelOpen={false}
        gitCwd={null}
        onNewThreadInProject={vi.fn()}
        onRunProjectScript={vi.fn()}
        onAddProjectScript={vi.fn()}
        onUpdateProjectScript={vi.fn()}
        onDeleteProjectScript={vi.fn()}
      />,
    );
    expect(markup).toContain('data-slot="vibe-thread-board-link"');
    expect(markup).toContain("Back to Vibe board (Review chat)");
    expect(markup).toContain(">Review<");
    expect(markup).not.toContain("data-project-scripts");
    expect(markup).not.toContain("data-git-actions");
  });
});
