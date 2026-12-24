import { describe, expect, it } from "vite-plus/test";

import {
  findSollaFeatureMentions,
  getSollaFeatureMention,
  parseSideChatSlashCommand,
  searchSollaFeatureMentions,
  sideChatRequestMessage,
} from "./sollaFeatureMentions.ts";

describe("Solla feature mentions", () => {
  it("suggests canonical references with descriptions", () => {
    expect(searchSollaFeatureMentions("").map(({ label }) => label)).toEqual([
      "@sidechat",
      "@action",
      "@browser",
      "@vibe",
    ]);
    expect(searchSollaFeatureMentions("SID")).toMatchObject([
      { label: "@sidechat", description: expect.stringContaining("inherits context") },
    ]);
    expect(searchSollaFeatureMentions("BROW")).toMatchObject([{ label: "@browser" }]);
    expect(searchSollaFeatureMentions("VIB")).toMatchObject([
      { label: "@vibe", description: expect.stringContaining("Kanban") },
    ]);
    expect(searchSollaFeatureMentions("project")).toMatchObject([{ label: "@action" }]);
    expect(searchSollaFeatureMentions("action.ts")).toEqual([]);
  });

  it("finds feature aliases in prose with their exact source ranges", () => {
    const text = "Create an @SideChat to document the (@action).";
    const mentions = [...findSollaFeatureMentions(text)];
    expect(mentions.map(({ feature }) => feature.name)).toEqual(["sidechat", "action"]);
    expect(mentions.map(({ start, end }) => text.slice(start, end))).toEqual([
      "@SideChat",
      "@action",
    ]);
    expect(getSollaFeatureMention("@SIDECHAT")?.title).toBe("Side chat");
    expect(getSollaFeatureMention("@vibe")?.guidance).toContain(
      "preInstallDrainMinutes (0-120, wait for running Vibe work before starting a deploy)",
    );
    expect(getSollaFeatureMention("@vibe")?.guidance).toContain(
      "deployAlsoInstallsOn (connected computers that wait also covers)",
    );
    expect(getSollaFeatureMention("@vibe")?.guidance).not.toMatch(/restarts?\s+Solla/i);
    expect(getSollaFeatureMention("@action.")).toBeUndefined();
  });

  it("ignores longer names, file paths, emails, and decorators", () => {
    const lookalikes = [
      "@actions",
      "@action.ts",
      "@browser.ts",
      "@browser/tab",
      "@action/file",
      "@sidechat\\file",
      "@actionName",
      "@actionable",
      "@action-é",
      "@actionée",
      "user@action.example",
      "@action(config)",
    ];
    expect([...findSollaFeatureMentions(lookalikes.join(" "))]).toEqual([]);
  });
});

describe("/sidechat", () => {
  it("keeps a multiline task and references when converting the command into a request", () => {
    const task = parseSideChatSlashCommand("  /SIDECHAT inspect the @action\nCheck its tests. ");
    expect(task).toBe("inspect the @action\nCheck its tests.");
    expect(sideChatRequestMessage(task!)).toContain(
      "@sidechat (Solla side chat) for this task:\n\ninspect the @action\nCheck its tests.",
    );
  });

  it("distinguishes missing tasks from ordinary prose and other commands", () => {
    expect(parseSideChatSlashCommand("/sidechat  ")).toBe("");
    expect(parseSideChatSlashCommand("Use /sidechat to review it")).toBeNull();
    expect(parseSideChatSlashCommand("/sidechats review it")).toBeNull();
    expect(parseSideChatSlashCommand("/sidechat/review")).toBeNull();
  });
});
