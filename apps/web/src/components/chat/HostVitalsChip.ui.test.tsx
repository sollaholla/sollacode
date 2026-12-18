import { EnvironmentId, type HostVitals } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { TooltipProvider } from "../ui/tooltip";
import { HostVitalsChip } from "./HostVitalsChip";

const { query, hostVitals } = vi.hoisted(() => ({
  query: vi.fn(),
  hostVitals: vi.fn(),
}));
const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const vitals = {
  readAt: DateTime.makeUnsafe(0),
  battery: { percent: 87, pluggedIn: false },
  storage: { freeBytes: 17_000_000_000, totalBytes: 500_000_000_000 },
} satisfies HostVitals;

vi.mock("~/state/environments", () => ({ usePrimaryEnvironmentId: () => local }));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: query }));
vi.mock("~/state/server", () => ({ serverEnvironment: { hostVitals } }));
vi.mock("./StorageCleanupPopover", () => ({
  StorageCleanupPopover: ({
    environmentId,
    storage,
    compact,
    hostLabel,
  }: {
    environmentId: EnvironmentId;
    storage: NonNullable<HostVitals["storage"]>;
    compact?: boolean;
    hostLabel?: string;
  }) => (
    <button
      data-environment={environmentId}
      data-free={storage.freeBytes}
      data-compact={compact ? "true" : "false"}
      data-host-label={hostLabel ?? ""}
    >
      Storage details
    </button>
  ),
}));

function render(
  environmentId: EnvironmentId,
  options?: { readonly compact?: boolean; readonly hostLabel?: string },
) {
  return renderToStaticMarkup(
    <TooltipProvider>
      <HostVitalsChip
        environmentId={environmentId}
        compact={options?.compact}
        hostLabel={options?.hostLabel}
      />
    </TooltipProvider>,
  );
}

describe("HostVitalsChip", () => {
  beforeEach(() => {
    hostVitals.mockClear();
    query.mockReturnValue({ data: vitals });
    vi.stubGlobal("window", { desktopBridge: {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows the storage control for the host desktop's own environment", () => {
    const html = render(local);
    expect(hostVitals).toHaveBeenCalledWith({ environmentId: local, input: {} });
    expect(html).toContain('data-environment="local"');
    expect(html).toContain('data-free="17000000000"');
    expect(html).not.toContain("Battery:");
  });

  it("continues to show battery and storage for a remote environment", () => {
    const html = render(remote);
    expect(html).toContain('data-environment="remote"');
    expect(html).toContain("Battery: 87%, on battery");
    expect(html).not.toContain('role="status"');
  });

  it("hides the local chip when no storage data is available", () => {
    query.mockReturnValue({ data: { ...vitals, storage: null } });
    expect(render(local)).toBe("");
  });

  it("forwards compact sizing and redacted host labels for multi-environment headers", () => {
    const html = render(remote, { compact: true, hostLabel: "Studio Mac 10.0.0.5" });
    expect(html).toContain('data-environment="remote"');
    expect(html).toContain('data-compact="true"');
    expect(html).toContain("Studio Mac");
    expect(html).not.toContain("10.0.0.5");
    expect(html).toContain('aria-label="Host status for Studio Mac');
  });
});
