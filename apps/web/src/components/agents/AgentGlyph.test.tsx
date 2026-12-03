import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { AgentGlyph } from "./AgentGlyph";

describe("AgentGlyph", () => {
  it("stacks gas, stars and glass with no top-right corner state indicator in any mood", () => {
    const count = (markup: string) => markup.match(/<img /g)?.length;
    for (const mood of [
      "idle",
      "working",
      "waiting",
      "blocked",
      "happy",
      "speaking",
      "sleeping",
    ] as const) {
      expect(count(renderToStaticMarkup(<AgentGlyph agentId="one" online mood={mood} />))).toBe(3);
    }
    expect(count(renderToStaticMarkup(<AgentGlyph agentId="one" online={false} />))).toBe(3);
    expect(
      count(renderToStaticMarkup(<AgentGlyph agentId="one" online={false} mood="working" />)),
    ).toBe(3);
  });

  it("gives two agents different orbs by their stored color", () => {
    const orb = (avatarColor: number) =>
      /data-orb="([a-z]+)"/.exec(
        renderToStaticMarkup(<AgentGlyph agentId="one" online avatarColor={avatarColor} />),
      )?.[1];
    expect(orb(0)).toBe("orion");
    expect(orb(1)).toBe("abyss");
  });

  it("plays the 3D moving galaxy clip while live, working, or speaking, and never at rest or offline", () => {
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online />)).not.toContain("<video");
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online mood="waiting" />)).not.toContain(
      "<video",
    );
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online mood="happy" />)).not.toContain(
      "<video",
    );
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online mood="working" />)).toContain(
      "<video",
    );
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online mood="speaking" />)).toContain(
      "<video",
    );
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online live />)).toContain("<video");
    expect(renderToStaticMarkup(<AgentGlyph agentId="one" online={false} live />)).not.toContain(
      "<video",
    );
    expect(
      renderToStaticMarkup(<AgentGlyph agentId="one" online={false} mood="working" />),
    ).not.toContain("<video");
    expect(
      renderToStaticMarkup(<AgentGlyph agentId="one" online={false} mood="speaking" />),
    ).not.toContain("<video");
  });

  it("stays decorative", () => {
    const markup = renderToStaticMarkup(<AgentGlyph agentId="one" online />);
    expect(markup).toContain('aria-hidden="true"');
    expect(markup.match(/alt=""/g)).toHaveLength(3);
  });
});
