import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import {
  attentionReason,
  blockerTitle,
  customTag,
  fixtureBaseDir,
  longTitle,
  longVersion,
  pauseReason,
  projectTitle,
  seedFixture,
} from "./vibe-responsive-fixture.mjs";

const [, , directory, webOrigin] = process.argv;
NodeAssert.ok(
  directory && webOrigin,
  "Usage: node scripts/test-vibe-responsive.mjs <fixture-directory> <web-origin | --seed>",
);
const baseDir = fixtureBaseDir(directory);
if (webOrigin === "--seed") {
  seedFixture(baseDir);
  process.exit(0);
}
const origin = new URL(webOrigin);
NodeAssert.ok(
  origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname),
  "Use the isolated loopback web server.",
);
const { chromium } = NodeModule.createRequire(
  new URL("../apps/desktop/package.json", import.meta.url),
)("playwright-core");
const browser = await chromium.launch({ executablePath: process.env.VIBE_TEST_CHROMIUM });
const evidence = NodePath.join(baseDir, "evidence");
NodeFS.mkdirSync(evidence, { recursive: true });

async function checkBounds(element, { editable = false, maxHeight } = {}) {
  await element.waitFor({ state: "visible" });
  const bounds = await element.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    // `Button` uses an invisible `pointer-coarse:after:min-w-9` hit-area pseudo-element
    // that intentionally extends past compact (<36px) button boxes, inflating `scrollWidth`.
    // Measure actual child/text content bounds for buttons so real text overflow still fails.
    let contentOverflows = el.scrollWidth > el.clientWidth + 1;
    if (contentOverflows && el.tagName === "BUTTON") {
      const range = document.createRange();
      range.selectNodeContents(el);
      const contentRect = range.getBoundingClientRect();
      contentOverflows = contentRect.left < rect.left - 1 || contentRect.right > rect.right + 1;
    }
    return {
      left: rect.left,
      right: rect.right,
      height: el.offsetHeight,
      width: el.offsetWidth,
      viewport: document.documentElement.clientWidth,
      font: parseFloat(style.fontSize),
      documentWidth: document.documentElement.scrollWidth,
      contentOverflows,
    };
  });
  const label = String(element);
  NodeAssert.ok(
    bounds.left >= -1 && bounds.right <= bounds.viewport + 1,
    label + " escaped the viewport",
  );
  NodeAssert.equal(bounds.documentWidth, bounds.viewport, label + " caused document overflow");
  if (maxHeight !== undefined)
    NodeAssert.ok(
      bounds.height <= maxHeight,
      `${label} bloated to ${bounds.height}px (expected <= ${maxHeight}px)`,
    );
  if (editable) NodeAssert.ok(bounds.font >= 16, label + " font is smaller than 16px");
  else NodeAssert.ok(!bounds.contentOverflows, label + " has horizontal overflow");
  return bounds;
}

async function waitForFocus(element) {
  // Playwright's :focus matches the actual focused node, including inside a portal.
  await element.and(element.page().locator(":focus")).waitFor();
}

async function checkNoticeReason(page, reason) {
  const message = page.getByText(reason, { exact: true }).and(page.locator(":visible"));
  await checkBounds(message);
  NodeAssert.ok(
    await message.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return (
        range.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1 &&
        el.scrollHeight <= el.clientHeight + 1
      );
    }),
    reason + " should be fully visible beside the action",
  );
}

async function openBoard(context, { failFirstBoardLoad = false } = {}) {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  // Keep the in-flight blocker in the rendered snapshot only. Seeding a live
  // merging item would let the scheduler dispatch work or advance its status.
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const request = JSON.parse(message);
      if (failFirstBoardLoad && request.tag === "vibe.board.subscribe") {
        failFirstBoardLoad = false;
        socket.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: {
              _tag: "Failure",
              cause: [
                {
                  _tag: "Fail",
                  error: {
                    _tag: "VibeOperationError",
                    operation: "Load board",
                    detail: "Test connection lost",
                  },
                },
              ],
            },
          }),
        );
      } else {
        server.send(message);
      }
    });
    server.onMessage((message) => {
      const response = JSON.parse(message);
      if (response._tag !== "Chunk") {
        socket.send(message);
        return;
      }
      for (const value of response.values) {
        const ready = value.snapshot?.items?.find(
          (item) => item.itemId === "vibe-responsive-ready",
        );
        if (!ready) continue;
        value.snapshot.items.push({
          ...ready,
          itemId: "vibe-responsive-blocker",
          title: blockerTitle,
          status: "merging",
          mergePriority: true,
        });
      }
      socket.send(JSON.stringify(response));
    });
  });
  const output = NodeChildProcess.execFileSync(
    process.execPath,
    [
      "apps/server/src/bin.ts",
      "auth",
      "pairing",
      "create",
      "--base-dir",
      baseDir,
      "--base-url",
      origin.origin,
    ],
    { encoding: "utf8" },
  );
  const pairing = output.match(/https?:\S+\/pair#token=[\w-]+/)?.[0];
  NodeAssert.ok(pairing, "Auth CLI did not return a pairing URL");
  try {
    await page.goto(pairing, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForURL((url) => url.pathname !== "/pair", { timeout: 60_000 });
  } catch {
    throw new Error("Could not pair with the isolated Vibe test server.");
  }
  await page.goto(new URL("/vibe", origin).href, { waitUntil: "commit", timeout: 30_000 });
  await page
    .getByRole("button", { name: new RegExp("^" + projectTitle) })
    .waitFor({ timeout: 45_000 });
  await page.locator("#boot-shell").waitFor({ state: "hidden", timeout: 30_000 });
  for (const toast of await page.locator('[data-slot="toast-close"]:visible').all())
    await toast.click();
  return page;
}

async function checkPhone(width, height) {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: true,
    isMobile: true,
    reducedMotion: width === 390 ? "no-preference" : "reduce",
  });
  let page;
  try {
    page = await openBoard(context, { failFirstBoardLoad: width === 390 });
    NodeAssert.deepEqual(
      await page.evaluate(() => [innerWidth, matchMedia("(pointer: coarse)").matches]),
      [width, true],
    );
    await checkBounds(page.getByRole("button", { name: new RegExp("^" + longTitle) }));
    await page.getByRole("button", { name: new RegExp("^" + projectTitle) }).tap();
    if (width === 390) {
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await checkBounds(retry, { maxHeight: 38 });
      await page.screenshot({ path: NodePath.join(evidence, "board-retry-390.png") });
      await retry.tap();
    }
    const header = page
      .locator("header")
      .filter({ has: page.getByRole("heading", { name: projectTitle, exact: true }) });
    await checkBounds(header);
    await checkBounds(header.getByRole("heading"));
    const release = page.getByText("Passed review and ready to ship.", { exact: true });
    await checkBounds(release);
    NodeAssert.equal(await release.evaluate((el) => getComputedStyle(el).webkitLineClamp), "none");
    const statusLight = header.getByTestId("vibe-board-status-light");
    const boardMenuToggle = header.getByTestId("vibe-board-mobile-menu-toggle");
    await checkBounds(statusLight, { maxHeight: 38 });
    await checkBounds(boardMenuToggle, { maxHeight: 38 });
    await boardMenuToggle.tap();
    const boardMenu = page.locator("#vibe-board-mobile-menu");
    for (const name of [
      /^Release.*Deploy failed/,
      /^Filter/,
      /^Models and board settings$/,
      /^Resume Vibe board$/,
      /^New item$/,
    ]) {
      await checkBounds(boardMenu.getByRole("button", { name }), { maxHeight: 38 });
    }
    NodeAssert.equal(
      await boardMenu.getByRole("button", { name: /^Auto-tag untagged items$/ }).count(),
      0,
    );
    await page.keyboard.press("Escape");

    const inspect = page.getByRole("button", { name: "Inspect item", exact: true });
    await checkNoticeReason(page, attentionReason);
    await checkNoticeReason(page, pauseReason);
    await checkBounds(inspect, { maxHeight: 38 });
    await checkBounds(page.getByRole("button", { name: "Open blocker", exact: true }), {
      maxHeight: 38,
    });
    if (width === 390)
      await page.screenshot({ path: NodePath.join(evidence, "notice-reasons-390.png") });
    const inspectElement = await inspect.elementHandle();
    await inspect.press("Enter");
    const detail = page.getByRole("dialog", { name: "Item details", exact: true });
    await checkBounds(detail);
    NodeAssert.equal(await detail.getAttribute("aria-modal"), "true");
    const close = detail.getByRole("button", { name: "Close", exact: true });
    await waitForFocus(close);
    const panel = await detail.elementHandle();
    for (const key of ["Shift+Tab", "Tab", "Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      await page.waitForFunction((el) => el.contains(document.activeElement), panel);
    }
    NodeAssert.equal(await inspectElement.evaluate((el) => Boolean(el.closest("[inert]"))), true);
    await close.tap();
    await detail.waitFor({ state: "hidden" });
    await waitForFocus(inspect);

    const tabs = page.getByRole("tablist", { name: "Board columns" });
    const queue = tabs.getByRole("tab", { name: /^Queue/ });
    await queue.press("ArrowRight");
    const needs = tabs.getByRole("tab", { name: /^Needs you/, selected: true });
    await waitForFocus(needs);
    NodeAssert.equal(await tabs.locator('[role="tab"][tabindex="0"]').count(), 1);
    NodeAssert.equal(
      await needs.getAttribute("aria-controls"),
      await page.getByRole("tabpanel", { name: /^Needs you/ }).getAttribute("id"),
    );
    await needs.press("End");
    await waitForFocus(tabs.getByRole("tab", { name: /^Done/, selected: true }));
    await page.getByRole("button", { name: /^Shipped archive/ }).tap();
    const shipped = page.getByRole("button", { name: /^Shipped item with a long version/ });
    await checkBounds(shipped);
    const version = shipped.getByText(longVersion, { exact: true });
    const grade = shipped.getByText("A", { exact: true });
    NodeAssert.ok(
      await version.evaluate((el) => el.scrollWidth > el.clientWidth && el.clientWidth > 0),
      "Version must truncate inside the card",
    );
    NodeAssert.ok(
      await grade.evaluate(
        (el) =>
          el.getBoundingClientRect().right <= el.closest("button").getBoundingClientRect().right,
      ),
      "Grade must fit in the card",
    );
    if (width === 390)
      await page.screenshot({ path: NodePath.join(evidence, "shipped-version-390.png") });

    await page.getByRole("button", { name: /^Ready to release / }).tap();
    await checkBounds(detail.getByRole("combobox", { name: "Item type" }), { maxHeight: 38 });
    const addTagBounds = await checkBounds(
      detail.getByRole("textbox", { name: "Add custom tag" }),
      {
        editable: true,
        maxHeight: 34,
      },
    );
    const badgePill = detail.locator("span.rounded-full", {
      hasText: "CustomizedHighPriorityLabelLong",
    });
    const removeTagButton = detail.getByRole("button", { name: "Remove tag " + customTag });
    const removableTagPill = removeTagButton.locator("..");
    const badgeBounds = await checkBounds(badgePill, { maxHeight: 32 });
    const removableTagBounds = await checkBounds(removableTagPill, { maxHeight: 32 });
    NodeAssert.ok(
      Math.abs(removableTagBounds.height - badgeBounds.height) <= 4,
      `Removable tag pill (${removableTagBounds.height}px) should match badge pill (${badgeBounds.height}px)`,
    );
    NodeAssert.ok(
      addTagBounds.height <= 34,
      `Add custom tag input (${addTagBounds.height}px) should stay compact`,
    );
    await checkBounds(detail.getByRole("button", { name: "Inspect diff in Release" }), {
      maxHeight: 38,
    });
    await checkBounds(detail.getByRole("button", { name: "Add image" }), { maxHeight: 38 });
    await checkBounds(detail.getByRole("button", { name: "Delete item" }), { maxHeight: 38 });
    NodeAssert.ok(
      await detail.evaluate((el) => {
        const scrollport = el.querySelector(".overflow-y-auto");
        const deleteBtn = Array.from(el.querySelectorAll("button")).find((btn) =>
          btn.textContent?.includes("Delete item"),
        );
        const footer = deleteBtn?.closest("div.border-t");
        if (!scrollport || !footer) return false;
        return scrollport.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top + 1;
      }),
      "Detail scrollport must sit above the Delete item footer without overlapping",
    );
    if (width === 390)
      await page.screenshot({ path: NodePath.join(evidence, "detail-compact-390.png") });
    await detail.getByRole("combobox", { name: "Item type" }).tap();
    await checkBounds(page.getByRole("option", { name: "CustomizedTypeWithLongIdentifier" }));
    await page.keyboard.press("Escape");
    await detail.waitFor();
    const inspectDiff = detail.getByRole("button", { name: "Inspect diff in Release" });
    const releaseDialog = page.getByRole("dialog", { name: "Release · " + projectTitle });
    await inspectDiff.press("Enter");
    await releaseDialog.waitFor();
    await page.keyboard.press("Escape");
    await releaseDialog.waitFor({ state: "hidden" });
    await waitForFocus(inspectDiff);
    if (width === 390)
      await page.screenshot({ path: NodePath.join(evidence, "release-focus-restored-390.png") });
    await page.keyboard.press("Tab");
    await waitForFocus(detail.getByRole("button", { name: "Approve & Ship", exact: true }));
    await inspectDiff.tap();
    await releaseDialog.waitFor();
    await releaseDialog.getByText("Close", { exact: true }).tap();
    await releaseDialog.waitFor({ state: "hidden" });
    await waitForFocus(inspectDiff);
    if (width === 390) {
      const portraitTrigger = await inspectDiff.elementHandle();
      await inspectDiff.press("Enter");
      await releaseDialog.waitFor();
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => innerWidth === 844);
      await releaseDialog.waitFor();
      await page.keyboard.press("Escape");
      await releaseDialog.waitFor({ state: "hidden" });
      await page.waitForFunction((el) => !el.isConnected, portraitTrigger);
      const landscapeDetail = page.getByRole("complementary", { name: "Item details" });
      const landscapeTrigger = landscapeDetail.getByRole("button", {
        name: "Inspect diff in Release",
      });
      await waitForFocus(landscapeTrigger);
      await checkBounds(landscapeTrigger, { maxHeight: 38 });
      NodeAssert.ok(
        await landscapeTrigger.evaluate(
          (el) =>
            new Promise((resolve) => {
              const observer = new IntersectionObserver(([entry]) => {
                observer.disconnect();
                resolve(entry.intersectionRatio >= 0.99);
              });
              observer.observe(el);
            }),
        ),
        "The restored focus target should be visible in the landscape detail",
      );
      await page.screenshot({ path: NodePath.join(evidence, "release-focus-landscape-844.png") });
      await page.keyboard.press("Tab");
      await waitForFocus(
        landscapeDetail.getByRole("button", { name: "Approve & Ship", exact: true }),
      );

      const previousTrigger = await landscapeTrigger.elementHandle();
      await landscapeTrigger.press("Enter");
      await releaseDialog.waitFor();
      await page.setViewportSize({ width, height });
      await page.waitForFunction((viewportWidth) => innerWidth === viewportWidth, width);
      await releaseDialog.getByText("Close", { exact: true }).tap();
      await releaseDialog.waitFor({ state: "hidden" });
      await page.waitForFunction((el) => !el.isConnected, previousTrigger);
      await waitForFocus(inspectDiff);
    }
    await close.tap();

    await boardMenuToggle.tap();
    const models = boardMenu.getByRole("button", { name: "Models and board settings" });
    await models.tap();
    const settings = page.locator("#vibe-board-model-settings");
    const chatMode = settings.getByRole("radiogroup", { name: "Ticket chat reuse mode" });
    for (const name of ["Reuse chats", "Fresh per round"]) {
      await checkBounds(chatMode.getByRole("radio", { name }), { maxHeight: 38 });
    }
    await settings.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await chatMode.getByRole("radio", { name: "Fresh per round" }).tap();
    const chatNote = settings.getByRole("note");
    NodeAssert.ok(
      await chatNote.evaluate((el) => {
        const panel = el.closest("#vibe-board-model-settings");
        const panelTop = panel.getBoundingClientRect().top + panel.clientTop;
        const note = el.getBoundingClientRect();
        return note.top >= panelTop - 1 && note.bottom <= panelTop + panel.clientHeight + 1;
      }),
      "Fresh per round note was clipped after selection",
    );
    await chatMode.getByRole("radio", { name: "Reuse chats" }).tap();
    const presets = settings
      .getByText("Presets", { exact: true })
      .locator("..")
      .getByRole("button");
    for (const preset of await presets.all()) await checkBounds(preset, { maxHeight: 34 });
    const usage = settings.getByRole("region", { name: "Provider usage" }).getByRole("button");
    NodeAssert.ok((await usage.count()) > 0);
    for (const badge of await usage.all()) await checkBounds(badge, { maxHeight: 34 });
    await usage.first().tap();
    NodeAssert.equal(await usage.first().getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    await presets
      .and(settings.getByRole("button", { pressed: false }))
      .first()
      .tap();
    const revert = settings.getByRole("button", { name: "Revert", exact: true }).first();
    await checkBounds(revert, { maxHeight: 36 });
    await checkBounds(settings.getByRole("button", { name: /^Apply( all)?$/ }).first(), {
      maxHeight: 36,
    });
    if (width === 390) {
      await revert.scrollIntoViewIfNeeded();
      await page.screenshot({ path: NodePath.join(evidence, "models-dirty-390.png") });
    }
    await revert.tap();
    await settings.getByRole("button", { name: "Collapse models and board settings" }).tap();

    await boardMenuToggle.tap();
    await boardMenu.getByRole("button", { name: "New item", exact: true }).tap();
    const request = page.getByRole("dialog", { name: "New Vibe request", exact: true });
    await checkBounds(
      request.getByRole("button", { name: "Provider account and switch-user controls" }),
      { maxHeight: 38 },
    );
    await request.getByRole("tab", { name: "Manual" }).tap();
    const newTag = request.getByRole("textbox", { name: "Add tag" });
    await checkBounds(newTag, { editable: true, maxHeight: 38 });
    if (width === 390) {
      await newTag.tap();
      const input = await newTag.elementHandle();
      await page.setViewportSize({ width, height: 460 });
      await page.waitForFunction((el) => {
        const field = el.getBoundingClientRect();
        const scrollArea = el.closest('[data-slot="scroll-area-viewport"]').getBoundingClientRect();
        return (
          document.activeElement === el &&
          field.top >= scrollArea.top - 1 &&
          field.bottom <= scrollArea.bottom + 1
        );
      }, input);
      await page.setViewportSize({ width, height });
    }
    await request.getByRole("button", { name: "Close", exact: true }).tap();

    await boardMenuToggle.tap();
    await boardMenu.getByRole("button", { name: /^Filter/ }).tap();
    const sheet = page.getByRole("dialog", { name: "Filter & edit tags", exact: true });
    const editor = page.getByRole("dialog", { name: "Edit tag", exact: true });
    const pencil = (tag) =>
      sheet.getByRole("button", { name: "Edit " + tag + " tag", exact: true });
    const toggle = (tag) => sheet.getByRole("button", { name: new RegExp("^" + tag) });
    await toggle(customTag).tap();
    await pencil(customTag).press("Enter");
    await checkBounds(editor.getByRole("textbox", { name: "Name" }), {
      editable: true,
    });
    await editor.getByRole("button", { name: "Cancel" }).tap();
    await waitForFocus(pencil(customTag));
    if (width === 390) {
      const setTagName = async (from, to) => {
        await pencil(from).tap();
        await editor.getByRole("textbox", { name: "Name" }).fill(to);
        await editor.getByRole("button", { name: "Save" }).tap();
        await pencil(from).waitFor({ state: "detached" });
        await pencil(to).waitFor();
        await waitForFocus(sheet.getByRole("button", { name: "Done", exact: true }));
        NodeAssert.equal(await toggle(to).getAttribute("aria-pressed"), "true");
      };
      const renamed = "RenamedTagForPhoneViewports";
      try {
        await setTagName(customTag, renamed);
      } finally {
        if (await pencil(renamed).isVisible()) await setTagName(renamed, customTag);
      }
    }
    console.log("Passed phone checks at " + width + "px");
  } catch (error) {
    if (page) await page.screenshot({ path: NodePath.join(evidence, "failure-" + width + ".png") });
    throw error;
  } finally {
    await context.close();
  }
}

try {
  for (const [width, height] of [
    [360, 740],
    [375, 667],
    [390, 844],
    [430, 932],
  ])
    await checkPhone(width, height);
  const desktop = await browser.newContext({ viewport: { width: 1024, height: 719 } });
  const page = await openBoard(desktop);
  await page.getByRole("button", { name: new RegExp("^" + projectTitle) }).click();
  for (const [width, height] of [
    [768, 840],
    [1024, 719],
    [1280, 840],
  ]) {
    await page.setViewportSize({ width, height });
    await page.getByText("Passed review and ready to ship.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Inspect item", exact: true }).waitFor();
    await page.getByRole("button", { name: "New item", exact: true }).waitFor();
    const queueCard = page.getByRole("button", { name: /^Queue item for narrow screens/ });
    await queueCard.scrollIntoViewIfNeeded();
    await queueCard.click({ trial: true });
    await checkBounds(queueCard);
    if (width === 1024)
      await page.screenshot({ path: NodePath.join(evidence, "board-desktop-1024.png") });
    console.log("Passed populated desktop checks at " + width + "×" + height);
  }
} finally {
  await browser.close();
}
