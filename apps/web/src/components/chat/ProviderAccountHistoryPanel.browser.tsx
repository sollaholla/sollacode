import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";

import { ProviderAccountSwitcher } from "./ProviderAccountSwitcher";

const DAY_MS = 86_400_000;
const daysFromNow = (days: number) => Date.now() + days * DAY_MS;
const iso = (days: number) => new Date(daysFromNow(days)).toISOString();

const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  supportsAccountSwitch: true,
  auth: { status: "authenticated", email: "work@example.com", label: "ChatGPT Pro Subscription" },
  accountUsage: {
    rateLimits: {
      secondary: {
        usedPercent: 38,
        windowDurationMins: 10_080,
        resetsAt: Math.round(daysFromNow(3) / 1000),
      },
      credits: { hasCredits: true, unlimited: false, balance: "42" },
    },
  },
  accountUsageReportedAt: iso(0),
  checkedAt: iso(0),
  models: [],
  slashCommands: [],
  skills: [],
  pastAccounts: [
    {
      id: "past-1",
      email: "a.rather.long.name.for.an.account@studio.example.com",
      plan: "ChatGPT Plus Subscription",
      windows: [
        { key: "weekly", label: "Weekly", usedPercent: 64, resetAt: daysFromNow(2) },
        { key: "review", label: "Code review", usedPercent: 91, resetAt: daysFromNow(-1) },
        { key: "credits", label: "Credits", usedPercent: null, resetAt: null, detail: "12" },
      ],
      usageReportedAt: iso(-3),
      lastSignedInAt: iso(-3),
    },
    {
      id: "past-2",
      email: "home@example.com",
      windows: [],
      usageReportedAt: null,
      lastSignedInAt: iso(-400),
    },
  ],
};

it("lists past accounts, and says by tap and keyboard why they can't be used", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const shots = import.meta.env.VITE_ACCOUNT_HISTORY_SHOTS;
  const shoot = async (name: string) => {
    if (!shots) return;
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished),
    );
    await page.screenshot({ path: `${shots}/${name}.png` });
  };

  const open = async (key: string) => {
    root.render(
      <ProviderAccountSwitcher
        key={key}
        providers={[codex]}
        activeInstanceId={codex.instanceId}
        environmentId={EnvironmentId.make("env-studio")}
        activeSwitch={null}
        side="bottom"
        onSwitchUser={() => undefined}
      />,
    );
    await userEvent.click(
      page.getByRole("button", { name: "Provider account and switch-user controls" }),
    );
  };

  try {
    for (const dark of [false, true]) {
      for (const width of [320, 390, 430, 1280]) {
        const name = `${width}-${dark ? "dark" : "light"}`;
        await page.viewport(width, 760);
        document.documentElement.classList.toggle("dark", dark);
        container.className = "flex justify-end bg-background p-3 text-foreground";
        await open(name);
        const list = page.getByRole("group", { name: "Codex accounts" });
        await expect.element(list).toBeVisible();
        await expect.poll(() => list.element().textContent).toContain("Reset since last reading");
        await shoot(`list-${name}`);

        const use = page.getByRole("button", { name: /^Use account/u }).first();
        const explanation = document.getElementById(
          use.element().getAttribute("aria-controls") ?? "",
        )!;
        // Greyed-out controls are skipped by a click that waits for an enabled one.
        await userEvent.click(use, { force: true });
        await expect.element(explanation).toBeVisible();
        await shoot(`explained-${name}`);
        await userEvent.keyboard("{Enter}");
        await expect.element(explanation).not.toBeVisible();
        await userEvent.keyboard(" ");
        await expect.element(explanation).toBeVisible();
        expect(explanation.textContent).toContain("This is a past account.");

        await userEvent.click(
          page.getByRole("button", { name: /^Remove the account last signed in/u }).first(),
        );
        await expect
          .element(page.getByRole("region", { name: "Confirm removing this past account" }))
          .toBeVisible();
        await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
        await shoot(`removing-${name}`);
        await userEvent.keyboard("{Escape}");
        await expect.element(list).toBeVisible();

        // Everything stays inside the screen and the popup, at its compact size.
        const popup = document.querySelector('[data-slot="popover-popup"]')!;
        const bounds = popup.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(width);
        for (const element of list.element().querySelectorAll("button, li, p, span")) {
          const rect = element.getBoundingClientRect();
          if (rect.width === 0) continue;
          expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
          expect(rect.right).toBeLessThanOrEqual(bounds.right);
          if (element.tagName === "BUTTON") expect(rect.height).toBeLessThanOrEqual(36);
        }
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        await userEvent.keyboard("{Escape}");
        await expect.element(list).not.toBeInTheDocument();
      }
    }

    // Hovering or tabbing to the button is enough, without pressing it.
    await page.viewport(1280, 760);
    await open("tooltip");
    const firstUse = page.getByRole("button", { name: /^Use account/u }).first();
    const tooltip = () => document.querySelector('[data-slot="tooltip-popup"]')?.textContent ?? "";
    await userEvent.hover(firstUse, { force: true });
    await expect.poll(tooltip).toContain("This is a past account.");
    await shoot("hovered");
    await userEvent.unhover(firstUse, { force: true });
    await expect.poll(tooltip).toBe("");
    page.getByRole("group", { name: "Codex accounts" }).element().focus();
    for (let tabs = 0; tabs < 8 && document.activeElement !== firstUse.element(); tabs += 1) {
      await userEvent.keyboard("{Tab}");
    }
    await expect.element(firstUse).toHaveFocus();
    await expect.poll(tooltip).toContain("This is a past account.");

    // On a small phone the list scrolls: the last row's explanation still opens in view.
    for (const height of [640, 480]) {
      await page.viewport(320, height);
      await open(`small-${height}`);
      const lastUse = page.getByRole("button", { name: /^Use account/u }).last();
      await userEvent.click(lastUse, { force: true });
      const explanation = document.getElementById(
        lastUse.element().getAttribute("aria-controls") ?? "",
      )!;
      await expect.element(explanation).toBeVisible();
      const popup = document.querySelector('[data-slot="popover-popup"]')!;
      await expect
        .poll(
          () => explanation.getBoundingClientRect().bottom - popup.getBoundingClientRect().bottom,
          { message: `explanation past the popup's edge at 320 x ${height}` },
        )
        .toBeLessThanOrEqual(0);
      await shoot(`explained-320x${height}`);
    }
  } finally {
    document.documentElement.classList.remove("dark");
    root.unmount();
    container.remove();
  }
});
