import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ProviderUninstallSection } from "./ProviderUninstallSection";

const render = (
  plan: Parameters<typeof ProviderUninstallSection>[0]["plan"],
  overrides: Partial<Parameters<typeof ProviderUninstallSection>[0]> = {},
) =>
  renderToStaticMarkup(
    <ProviderUninstallSection
      displayName="Acme Code"
      hostLabel="Studio Mac"
      plan={plan}
      outcome={null}
      isUninstalling={false}
      onRunUninstall={() => {}}
      {...overrides}
    />,
  );

describe("ProviderUninstallSection", () => {
  it("offers the uninstall, naming the computer and what is kept", () => {
    const markup = render({ kind: "command", command: "npm uninstall -g acme-code", paths: [] });
    expect(markup).toContain("Uninstall Acme Code CLI");
    expect(markup).toContain("Removes the Acme Code CLI from Studio Mac.");
    expect(markup).toContain("Sign-ins, settings and chats are kept.");
    expect(markup).toContain("Uninstall CLI…");
  });

  it("uses the CLI name and warns when multiple accounts share the CLI", () => {
    const markup = render(
      { kind: "command", command: "npm uninstall -g acme-code", paths: [] },
      { displayName: "Acme Code 2", cliName: "Acme Code", sharedAccountCount: 3 },
    );
    expect(markup).toContain("Uninstall Acme Code CLI");
    expect(markup).toContain("Removes the shared Acme Code CLI from Studio Mac.");
    expect(markup).toContain("All 3 Acme Code accounts on this computer use it");
    expect(markup).not.toContain("Acme Code 2 CLI");
  });

  it("offers no button for a CLI the server will not remove, and says where it is", () => {
    const markup = render({ kind: "manual", command: null, paths: ["/Users/me/bin/acme"] });
    expect(markup).not.toContain("<button");
    expect(markup).toContain("so it won&#x27;t remove it");
    expect(markup).toContain("/Users/me/bin/acme");
  });

  it("shows progress and the last outcome", () => {
    const plan = { kind: "files" as const, command: null, paths: ["/Users/me/.acme/bin/acme"] };
    const running = render(plan, { isUninstalling: true });
    expect(running).toContain("Uninstalling");
    expect(running).toContain("disabled");
    const failed = render(plan, {
      outcome: { tone: "error", text: "A chat is working with this provider." },
    });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("A chat is working with this provider.");
  });
});
