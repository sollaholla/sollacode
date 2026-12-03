import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { getRenderablePatch, resolveFileDiffPath } from "~/lib/diffRendering";
import { DiffFileListRail } from "./DiffFileListRail";

const PATCH = [
  "diff --git a/src/ui/Card.tsx b/src/ui/Card.tsx",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/ui/Card.tsx",
  "@@ -0,0 +1,2 @@",
  "+export function Card() {}",
  "+export default Card;",
].join("\n");

describe("DiffFileListRail", () => {
  it("renders file basename, directory, change badge, and line stats", () => {
    const parsed = getRenderablePatch(PATCH, "rail-test");
    if (!parsed || parsed.kind !== "files") throw new Error("expected patch files");
    const files = parsed.files.map((fileDiff) => ({
      fileKey: "k-card",
      filePath: resolveFileDiffPath(fileDiff),
      fileDiff,
      collapsed: false,
    }));

    const markup = renderToStaticMarkup(
      <DiffFileListRail files={files} activeFileKey="k-card" onSelectFile={vi.fn()} />,
    );

    expect(markup).toContain("data-diff-file-list-rail");
    expect(markup).toContain("Card.tsx");
    expect(markup).toContain("src/ui");
    expect(markup).toContain("+2");
    expect(markup).toContain('aria-label="Added"');
    expect(markup).toContain('aria-current="true"');
  });
});
