// @vitest-environment happy-dom

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params = {},
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to.replace(/\$(\w+)/g, (_, name: string) => params[name] ?? "")} {...rest}>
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

const vibeHeader = (threadId: string, projectId?: ProjectId) =>
  renderToStaticMarkup(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("env-1")}
      activeThreadId={ThreadId.make(threadId)}
      activeProjectId={projectId}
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

  it.each([
    ["vibe-item:item-1", "Builder chat"],
    ["vibe-review:item-1", "Review chat"],
    ["vibe-advisor:item-1", "Advisor chat"],
    ["vibe-release:item-1", "Release chat"],
    ["vibe-deploy:release-1", "Deploy chat"],
    ["vibe-intake:run-1", "Auto-route chat"],
    ["vibe-tag:run-1", "Auto-tag chat"],
    ["vibe-steer:proj-1:run-1", "Steering chat"],
  ])("leads %s back to its board with a ‹ Vibe chip", (threadId, role) => {
    const template = document.createElement("template");
    template.innerHTML = vibeHeader(threadId, ProjectId.make("proj-1"));
    const chip = template.content.querySelector('[data-slot="vibe-thread-board-link"]')!;
    expect(chip.getAttribute("href")).toBe("/vibe/env-1/proj-1");
    expect(chip.getAttribute("aria-label")).toBe(`Back to Vibe board (${role})`);
    expect(chip.textContent).toBe("Vibe");
    expect(chip.children).toHaveLength(2);
    expect(chip.firstElementChild?.classList.contains("lucide-chevron-left")).toBe(true);
    expect(chip.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  });

  it("leads a Vibe chat without a project to the Vibe dashboard", () => {
    expect(vibeHeader("vibe-item:item-1")).toMatch(/<a href="\/vibe"[^>]*vibe-thread-board-link/);
  });

  it("shows no Vibe chip on an ordinary chat", () => {
    expect(header(false)).not.toContain("vibe-thread-board-link");
  });

  it("hides scripts and git on read-only Vibe review chats", () => {
    const markup = vibeHeader("vibe-review:item-1", ProjectId.make("proj-1"));
    expect(markup).not.toContain("data-project-scripts");
    expect(markup).not.toContain("data-git-actions");
  });
});
