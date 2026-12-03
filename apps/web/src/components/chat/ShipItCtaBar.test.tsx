import { MessageId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { TooltipProvider } from "~/components/ui/tooltip";

import { ShipItCtaBar } from "./ShipItCtaBar";
import { ShipItMessageChipRow } from "./ShipItMessageChipRow";

describe("ShipItCtaBar & ShipItMessageChipRow", () => {
  it("renders the glowing Ship it CTA button, summary, and dismiss control", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ShipItCtaBar
          cta={{
            activityId: "act-1",
            ctaId: "cta-1",
            label: "Ship it",
            summary: "Deploy Acme Web v2.4 to production",
            prompt: "Ship it",
            createdAt: "2026-11-21T10:00:00.000Z",
          }}
          onConfirmShip={vi.fn(() => true)}
          onDismiss={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-ship-it-cta-bar="cta-1"');
    expect(markup).toContain('data-ship-it-cta-button="true"');
    expect(markup).toContain("ship-it-cta-button");
    expect(markup).toContain("Ship it");
    expect(markup).toContain("Deploy Acme Web v2.4 to production");
    expect(markup).toContain('aria-label="Dismiss Ship it"');
  });

  it("renders ShipItMessageChipRow collapsed by default and reveals body when expanded", () => {
    const collapsed = renderToStaticMarkup(
      <ShipItMessageChipRow
        messageId={MessageId.make("msg-ship-it-cta-1__abc")}
        label="Ship it"
        isHighlighted={false}
        expanded={false}
        animateRocket
        onToggleExpanded={vi.fn()}
        renderBody={<div>Ship it</div>}
        collapsedMeta={null}
        expandedFooter={null}
        deliveryNotice={null}
      />,
    );

    expect(collapsed).toContain('data-ship-it-message-chip="true"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain("ship-it-chip-rocket");
    expect(collapsed).not.toContain('data-ship-it-message-expanded="true"');

    const expanded = renderToStaticMarkup(
      <ShipItMessageChipRow
        messageId={MessageId.make("msg-ship-it-cta-1__abc")}
        label="Ship it"
        isHighlighted={false}
        expanded
        onToggleExpanded={vi.fn()}
        renderBody={<div>Ship it</div>}
        collapsedMeta={null}
        expandedFooter={null}
        deliveryNotice={null}
      />,
    );

    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('data-ship-it-message-expanded="true"');
  });
});
