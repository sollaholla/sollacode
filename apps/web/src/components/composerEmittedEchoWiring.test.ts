// @effect-diagnostics nodeBuiltinImport:off - this test reads its own source file to
// assert a wiring invariant, which is a build-time concern rather than app runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

/**
 * The stale-echo guard only works if the editor actually remembers what it
 * emitted, and it is emitted from more than one place.
 *
 * The first attempt at this fix recorded echoes in `readSnapshot`, which the
 * parent calls imperatively - not in `handleEditorChange`, which is the path
 * that runs on every keystroke and every dictated word. The history stayed
 * empty, `isComposerStaleEcho` always answered false, and the fix shipped as a
 * no-op that read correctly in review. Nothing failed, because no unit test can
 * see a call site that was never added.
 *
 * So assert the wiring itself: every upward emit records first.
 */
const SOURCE = NodeFS.readFileSync(
  NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "ComposerPromptEditor.tsx",
  ),
  "utf8",
);

describe("composer emitted-echo wiring", () => {
  it("records an echo at every upward emit", () => {
    const lines = SOURCE.split("\n");
    const emitLines = lines
      .map((line, index) => ({ line, index }))
      .filter((entry) => entry.line.includes("onChangeRef.current("));

    expect(emitLines.length).toBeGreaterThan(0);

    for (const emit of emitLines) {
      // An emit whose text is not in the editor yet (a cancelled paste the
      // prop must write back) is the one place remembering would be wrong.
      const exempt = lines
        .slice(Math.max(0, emit.index - 3), emit.index)
        .some((line) => line.includes("echo-exempt:"));
      if (exempt) continue;
      const preceding = lines.slice(Math.max(0, emit.index - 16), emit.index).join("\n");
      expect(
        preceding,
        `the emit on line ${String(emit.index + 1)} does not remember what it emitted, so a ` +
          `value returning as a lagging prop will not be recognised as this editor's own echo`,
      ).toContain("rememberComposerEmittedValue");
    }
  });

  it("forgets its echoes in both editors once it takes a value from outside", () => {
    // Otherwise a send right after accepting a suggestion is skipped as an echo
    // of the empty box, and the sent text stays put.
    expect(SOURCE.split("emittedEchoesRef.current = NO_EMITTED_ECHOES").length - 1).toBe(2);
  });
});
