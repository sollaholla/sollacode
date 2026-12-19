import { ChevronDownIcon, PlayIcon, RotateCcwIcon, SquareIcon } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Button, buttonVariants } from "./button";

function classTokensOf(markup: string): string[] {
  const match = /class="([^"]+)"/.exec(markup);
  if (!match?.[1]) return [];
  return match[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .split(/\s+/);
}

describe("Button colored wire/outline icon color", () => {
  it("keeps muted-foreground icon styling scoped to neutral outline and ghost buttons", () => {
    const neutralOutline = buttonVariants({ variant: "outline", size: "xs" });
    expect(neutralOutline).toContain("text-foreground");
    expect(neutralOutline).toContain(
      "[&.text-foreground_svg:not([class*='text-'])]:text-muted-foreground",
    );
    expect(neutralOutline).toContain(
      "[&:not(.text-foreground)_svg:not([class*='opacity-'])]:opacity-100",
    );

    const neutralGhost = buttonVariants({ variant: "ghost", size: "xs" });
    expect(neutralGhost).toContain("text-foreground");
    expect(neutralGhost).toContain(
      "[&.text-foreground_svg:not([class*='text-'])]:text-muted-foreground",
    );
  });

  it("strips text-foreground on colored wire outline buttons while preserving neutral outline buttons", () => {
    const neutralHtml = renderToStaticMarkup(
      <Button variant="outline" size="xs" className="text-xs">
        <PlayIcon className="size-2.5" aria-hidden="true" />
        Neutral
      </Button>,
    );
    const neutralTokens = classTokensOf(neutralHtml);
    expect(neutralTokens).toContain("text-foreground");
    expect(neutralTokens).toContain("text-xs");

    const coloredCases = [
      {
        label: "Resume",
        className:
          "border-amber-500/45 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200",
        expected: ["text-amber-800", "dark:text-amber-200"],
        icon: <PlayIcon className="size-2.5" aria-hidden="true" />,
      },
      {
        label: "Start",
        className:
          "border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300",
        expected: ["text-sky-700", "dark:text-sky-300"],
        icon: (
          <>
            <PlayIcon className="size-2.5" aria-hidden="true" />
            <ChevronDownIcon className="size-2.5 opacity-75" aria-hidden="true" />
          </>
        ),
      },
      {
        label: "Retry",
        className:
          "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20",
        expected: ["text-destructive"],
        icon: <RotateCcwIcon className="size-2.5" aria-hidden="true" />,
      },
      {
        label: "Ready",
        className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
        expected: ["text-emerald-800", "dark:text-emerald-200"],
        icon: <SquareIcon className="size-2.5" aria-hidden="true" />,
        disabled: true,
      },
    ];

    for (const entry of coloredCases) {
      const html = renderToStaticMarkup(
        <Button variant="outline" size="xs" disabled={entry.disabled} className={entry.className}>
          {entry.icon}
          {entry.label}
        </Button>,
      );
      const tokens = classTokensOf(html);
      expect(tokens).not.toContain("text-foreground");
      expect(tokens).toContain(
        "[&:not(.text-foreground)_svg:not([class*='opacity-'])]:opacity-100",
      );
      for (const expectedToken of entry.expected) {
        expect(tokens).toContain(expectedToken);
      }
      if (entry.disabled) {
        expect(html).toContain("disabled");
        expect(tokens).toContain("disabled:opacity-64");
      }
    }
  });
});
