import { describe, expect, it } from "vite-plus/test";

import { collectComposerInlineTokens } from "./composerInlineTokens.ts";
import {
  composerReferenceHref,
  composerReferenceLabel,
  flattenComposerReferenceLinks,
  MAX_COMPOSER_REFERENCE_LABEL_LENGTH,
  parseComposerReferenceHref,
} from "./composerReferences.ts";
import { serializeComposerReferenceLink } from "./composerTrigger.ts";

const chat = { kind: "chat", id: "thread-7f0e", environmentId: null } as const;

function parseOne(text: string) {
  const tokens = collectComposerInlineTokens(`${text} `);
  expect(tokens).toHaveLength(1);
  return tokens[0]!;
}

describe("composer references", () => {
  it("round-trips a chat link through the token parser", () => {
    const source = serializeComposerReferenceLink("Rust ECS game engine", chat);
    expect(source).toBe("[Rust ECS game engine](solla://chat/thread-7f0e)");
    const token = parseOne(source);
    expect(token).toMatchObject({
      type: "mention",
      value: "solla://chat/thread-7f0e",
      source,
      label: "Rust ECS game engine",
      reference: chat,
    });
  });

  it("keeps awkward titles intact", () => {
    for (const title of [
      "Fix [WIP] parser]",
      "back\\slash and (parens)",
      "🚀 launch prep",
      "a ] b [ c \\ d",
    ]) {
      const token = parseOne(serializeComposerReferenceLink(title, chat));
      expect(token.type === "mention" ? token.label : null).toBe(title);
    }
  });

  it("carries the environment of a project on another computer", () => {
    const project = { kind: "project", id: "project 1/a", environmentId: "env-win" } as const;
    const href = composerReferenceHref(project);
    expect(href).toBe("solla://project/project%201%2Fa?environmentId=env-win");
    expect(parseComposerReferenceHref(href)).toEqual(project);
    const token = parseOne(serializeComposerReferenceLink("Lumen dashboard", project));
    expect(token.type === "mention" ? token.reference : null).toEqual(project);
  });

  it("round-trips an environment reference without redundant environmentId query params", () => {
    const env = { kind: "environment", id: "env-studio", environmentId: null } as const;
    expect(
      composerReferenceHref({
        kind: "environment",
        id: "env-studio",
        environmentId: "env-studio",
      }),
    ).toBe("solla://environment/env-studio");
    const source = serializeComposerReferenceLink("Studio Mac", env);
    expect(source).toBe("[Studio Mac](solla://environment/env-studio)");
    const token = parseOne(source);
    expect(token).toMatchObject({
      type: "mention",
      value: "solla://environment/env-studio",
      source,
      label: "Studio Mac",
      reference: env,
    });
    expect(flattenComposerReferenceLinks(`run on ${source} next`)).toBe("run on Studio Mac next");
  });

  it("clamps a very long title to one short line", () => {
    const title = `Orbit   api\n${"overhaul ".repeat(40)}`;
    const label = composerReferenceLabel(title);
    expect(Array.from(label)).toHaveLength(MAX_COMPOSER_REFERENCE_LABEL_LENGTH);
    expect(label.startsWith("Orbit api overhaul")).toBe(true);
    expect(label.endsWith("…")).toBe(true);
    const token = parseOne(serializeComposerReferenceLink(title, chat));
    expect(token.type === "mention" ? token.label : null).toBe(label);
  });

  it("ignores other schemes, empty ids and empty labels", () => {
    expect(parseComposerReferenceHref("solla://agent/x")).toBeNull();
    expect(parseComposerReferenceHref("solla://chat/")).toBeNull();
    expect(parseComposerReferenceHref("https://example.com/chat/x")).toBeNull();
    expect(collectComposerInlineTokens("[](solla://chat/x) ")).toEqual([]);
    expect(collectComposerInlineTokens("[ x ](https://example.com) ")).toEqual([]);
  });

  it("still parses file links beside a reference", () => {
    const text = `see [main.ts](/repo/main.ts) and ${serializeComposerReferenceLink("Docs", chat)} `;
    const tokens = collectComposerInlineTokens(text);
    expect(tokens.map((token) => (token.type === "mention" ? token.value : null))).toEqual([
      "/repo/main.ts",
      "solla://chat/thread-7f0e",
    ]);
    expect(tokens[0]?.type === "mention" ? tokens[0].reference : "x").toBeUndefined();
  });

  it("flattens links to their titles for plain text", () => {
    const text = `${serializeComposerReferenceLink("Fix [WIP] parser", chat)}, then ship`;
    expect(flattenComposerReferenceLinks(text)).toBe("Fix [WIP] parser, then ship");
    expect(flattenComposerReferenceLinks("[a.ts](/repo/a.ts) stays")).toBe(
      "[a.ts](/repo/a.ts) stays",
    );
  });
});
