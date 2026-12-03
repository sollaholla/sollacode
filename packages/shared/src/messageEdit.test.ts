import { describe, expect, it } from "vite-plus/test";
import { backgroundHeldMessageId, HELD_MESSAGE_PREFIX } from "./heldMessages.ts";
import {
  buildEditedMessageLinks,
  EDITED_MESSAGE_HEADER,
  editedMessagesSignature,
  formatEditedMessagePrompt,
  makeEditedMessageId,
  parseEditedMessage,
  parseEditedMessageId,
  parseEditedMessagePrompt,
  summarizeMessageEditChanges,
  truncateOriginalMessage,
} from "./messageEdit.ts";

describe("messageEdit", () => {
  it("round-trips edited message ids including special characters and held prefixes", () => {
    const id = makeEditedMessageId("msg-123", "uuid-1");
    expect(parseEditedMessageId(id)).toEqual({ originalMessageId: "msg-123" });

    const nested = makeEditedMessageId("held-user-message:msg:456", "uuid-2");
    expect(parseEditedMessageId(nested)).toEqual({
      originalMessageId: "held-user-message:msg:456",
    });

    const heldEdit = `${HELD_MESSAGE_PREFIX}${id}`;
    expect(parseEditedMessageId(heldEdit)).toEqual({ originalMessageId: "msg-123" });
    expect(parseEditedMessageId(backgroundHeldMessageId(id, "replace-session"))).toEqual({
      originalMessageId: "msg-123",
    });

    expect(parseEditedMessageId("msg-plain")).toBeNull();
  });

  it("truncates long original messages cleanly to one line", () => {
    const long = `First line\n   second line   ${"word ".repeat(60)}`;
    const truncated = truncateOriginalMessage(long, 60);
    expect(truncated.length).toBeLessThanOrEqual(60);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated).not.toContain("\n");
  });

  it("builds a prompt explaining the edit with a markdown strikethrough diff before the final text", () => {
    const originalText = "Please fix the login button color to blue.\nKeep the header unchanged.";
    const editedText = "Please fix the login button color to emerald.\nKeep the header unchanged.";
    const prompt = formatEditedMessagePrompt({ originalText, editedText });

    expect(prompt).toContain(EDITED_MESSAGE_HEADER);
    expect(prompt).toContain("NOT a new or duplicate request");
    expect(prompt).toContain("~~removed~~");
    expect(prompt).toContain("Original message (truncated):");
    expect(prompt).toContain("Please fix the login button color to ~~blue~~ <ins>emerald</ins>.");
    expect(prompt).toContain("Keep the header unchanged.");
    expect(prompt.indexOf("\n<edit_diff>\n")).toBeLessThan(prompt.indexOf("\n<edited_message>\n"));

    const parsed = parseEditedMessagePrompt(prompt);
    expect(parsed).toEqual({
      originalExcerpt: "Please fix the login button color to blue. Keep the header unchanged.",
      editedText,
      changesSummary:
        "Please fix the login button color to ~~blue~~ <ins>emerald</ins>.\nKeep the header unchanged.",
    });
  });

  it("renders inline strikethrough for pure deletions and <ins> for pure additions with GFM-safe spacing", () => {
    expect(
      summarizeMessageEditChanges(
        "Update the navbar color and also touch the footer.",
        "Update the navbar color.",
      ),
    ).toBe("Update the navbar color ~~and also touch the footer~~.");

    expect(
      summarizeMessageEditChanges(
        "Update the navbar color.",
        "Update the navbar color in dark mode.",
      ),
    ).toBe("Update the navbar color <ins>in dark mode</ins>.");
  });

  it("falls back to separate bounded removed and added lines when a line is completely rewritten", () => {
    expect(
      summarizeMessageEditChanges(
        "Delete the entire footer component.",
        "Keep navigation sticky on scroll.",
      ),
    ).toBe("~~Delete the entire footer component.~~\n<ins>Keep navigation sticky on scroll.</ins>");

    // Even when both sides exceed the diff budget, both removed and added spans stay balanced.
    const giantOld = `Old sentence ${"alpha ".repeat(400)}`;
    const giantNew = `New sentence ${"omega ".repeat(400)}`;
    const diff = summarizeMessageEditChanges(giantOld, giantNew);
    expect(diff).toContain("~~Old sentence");
    expect(diff).toContain("…~~");
    expect(diff).toContain("<ins>New sentence");
    expect(diff).toContain("…</ins>");
  });

  it("keeps edits visible inside long single-line and multi-line messages without truncating them away", () => {
    const prefix = "Start context ".repeat(80);
    const suffix = " trailing context".repeat(80);
    const singleDiff = summarizeMessageEditChanges(
      `${prefix}blue badge${suffix}`,
      `${prefix}emerald badge${suffix}`,
    );
    expect(singleDiff).toContain("~~blue~~ <ins>emerald</ins>");
    expect(singleDiff.startsWith("…")).toBe(true);
    expect(singleDiff.endsWith("…")).toBe(true);

    // Two edits far apart in a long single line keep both edits visible by trimming middle context.
    const middle = " unchanged filler".repeat(120);
    const twoEditsDiff = summarizeMessageEditChanges(
      `First blue item${middle} second small item`,
      `First emerald item${middle} second large item`,
    );
    expect(twoEditsDiff).toContain("~~blue~~ <ins>emerald</ins>");
    expect(twoEditsDiff).toContain("~~small~~ <ins>large</ins>");

    // Huge unchanged first line followed by small edit on line 2 must NOT truncate away line 2.
    const giantContextLine = "Keep this huge paragraph intact. ".repeat(70);
    const multiDiff = summarizeMessageEditChanges(
      `${giantContextLine}\nChange button to blue.`,
      `${giantContextLine}\nChange button to emerald.`,
    );
    expect(multiDiff).toContain("~~blue~~ <ins>emerald</ins>");

    // Edits >50 lines apart align cleanly and keep both edits.
    const linesOld = Array.from({ length: 70 }, (_, idx) => `Line ${idx + 1} content`);
    const linesNew = [...linesOld];
    linesNew[1] = "Line 2 updated";
    linesNew[65] = "Line 66 updated";
    const farMultiDiff = summarizeMessageEditChanges(linesOld.join("\n"), linesNew.join("\n"));
    expect(farMultiDiff).toContain("Line 2 ~~content~~ <ins>updated</ins>");
    expect(farMultiDiff).toContain("Line 66 ~~content~~ <ins>updated</ins>");

    // Long changed line (~1,450 chars) after a short unchanged line must compact its own
    // unchanged prefix instead of being dropped by line capping.
    const ctxLine = "Context line. ".repeat(15).trim();
    const longBody = "Detail word ".repeat(120);
    const case1Diff = summarizeMessageEditChanges(
      `${ctxLine}\n${longBody}blue.`,
      `${ctxLine}\n${longBody}emerald.`,
    );
    expect(case1Diff).toContain("~~blue~~ <ins>emerald</ins>");

    // Long changed line (~1,570 chars) before a short footer must never collapse to only truncation.
    const longLead = "Detail word ".repeat(130);
    const case2Diff = summarizeMessageEditChanges(
      `${longLead}blue.\nShort footer.`,
      `${longLead}emerald.\nShort footer.`,
    );
    expect(case2Diff).toContain("~~blue~~ <ins>emerald</ins>");

    // Tilde-heavy rewrite must bound post-escape length so the <ins> line is never dropped.
    const tildeHeavyOld = "~".repeat(900);
    const tildeHeavyNew = "Replacement requirement text";
    const tildeDiff = summarizeMessageEditChanges(tildeHeavyOld, tildeHeavyNew);
    expect(tildeDiff).toContain("<ins>Replacement requirement text</ins>");
    expect(tildeDiff.length).toBeLessThanOrEqual(1_600);
  });

  it("escapes single/triple tildes, trailing backslashes, and closing XML tags safely", () => {
    expect(
      summarizeMessageEditChanges("Latency ~50ms on C:\\dir\\", "Latency 10ms on C:\\out"),
    ).toBe("Latency ~~\\~50ms~~ <ins>10ms</ins> on C:\\~~dir\\\\~~ <ins>out</ins>");

    const editedText = "Mention </edited_message> and </edit_diff> literally in docs";
    const prompt = formatEditedMessagePrompt({
      originalText: "Mention ~~old~~ in docs",
      editedText,
    });
    expect(prompt).toContain("~~\\~\\~old\\~\\~~~");
    const parsed = parseEditedMessagePrompt(prompt);
    expect(parsed?.editedText).toBe(editedText);
  });

  it("remains backwards-compatible with legacy [Edited message] prompts even when body contains <edit_diff> or <edited_message>", () => {
    const legacyPrompt = [
      "[Edited message]",
      "Original message (truncated): Fix <edited_message> chip",
      "",
      "<edited_message>",
      "Wrap diff in <edit_diff>...</edit_diff> tags cleanly",
      "</edited_message>",
      "",
      "<edit_changes>",
      "- Old prompt",
      "+ New prompt",
      "</edit_changes>",
      "",
      "The user edited an earlier message they sent.",
    ].join("\n");

    expect(parseEditedMessagePrompt(legacyPrompt)).toEqual({
      originalExcerpt: "Fix <edited_message> chip",
      editedText: "Wrap diff in <edit_diff>...</edit_diff> tags cleanly",
      changesSummary: "- Old prompt\n+ New prompt",
    });

    // Diff-less current prompt with literal <edit_diff> inside <edited_message> must still parse cleanly.
    const diffLess = formatEditedMessagePrompt({
      originalText: "Discuss\n<edit_diff>\nfoo\n</edit_diff>",
      editedText: "Discuss\n<edit_diff>\nfoo\n</edit_diff>",
    });
    expect(parseEditedMessagePrompt(diffLess)?.editedText).toBe(
      "Discuss\n<edit_diff>\nfoo\n</edit_diff>",
    );
  });

  it("tolerates a single-line effort prefix while ignoring mid-message or same-line quotes", () => {
    const prompt = `high\n\n${formatEditedMessagePrompt({
      originalText: "Fix header",
      editedText: "Fix footer",
    })}`;
    expect(parseEditedMessagePrompt(prompt)?.editedText).toBe("Fix footer");

    const quoted = `Here is an example:\nLine 2\n${formatEditedMessagePrompt({
      originalText: "Fix header",
      editedText: "Fix footer",
    })}`;
    expect(parseEditedMessagePrompt(quoted)).toBeNull();

    const sameLinePrefix = `Example: ${formatEditedMessagePrompt({
      originalText: "Fix header",
      editedText: "Fix footer",
    })}`;
    expect(parseEditedMessagePrompt(sameLinePrefix)).toBeNull();
  });

  it("does not misparse messages from another chat or ordinary user messages", () => {
    const prompt = formatEditedMessagePrompt({ originalText: "Old", editedText: "New" });
    expect(
      parseEditedMessage({
        id: makeEditedMessageId("m1", "u1"),
        text: prompt,
        senderThreadId: "thread-other",
      }),
    ).toBeNull();
    expect(parseEditedMessage({ id: "m1", text: "Just a regular message" })).toBeNull();
  });

  it("builds bi-directional edit links and a stable signature", () => {
    const edit1Id = makeEditedMessageId("m1", "e1");
    const edit2Id = makeEditedMessageId("m1", "e2");
    const messages = [
      { id: "m1", role: "user", text: "Original request" },
      { id: "a1", role: "assistant", text: "Working on it" },
      {
        id: edit1Id,
        role: "user",
        text: formatEditedMessagePrompt({
          originalText: "Original request",
          editedText: "Updated request",
        }),
      },
      {
        id: edit2Id,
        role: "user",
        text: formatEditedMessagePrompt({
          originalText: "Original request",
          editedText: "Final request",
        }),
      },
    ];
    const links = buildEditedMessageLinks(messages);
    expect(links.editsByOriginalId.get("m1")?.map((m) => m.id)).toEqual([edit1Id, edit2Id]);
    expect(links.originalIdByEditId.get(edit1Id)).toBe("m1");
    expect(links.originalIdByEditId.get(edit2Id)).toBe("m1");
    expect(editedMessagesSignature(messages)).toBe(`${edit1Id}>m1;${edit2Id}>m1;`);
  });

  it("includes an edit of a follow-up in the first message's edit history", () => {
    const firstEditId = makeEditedMessageId("m1", "e1");
    const secondEditId = makeEditedMessageId(firstEditId, "e2");
    const message = {
      id: secondEditId,
      role: "user",
      text: formatEditedMessagePrompt({
        originalText: "First revision",
        editedText: "Latest revision",
      }),
    };
    // The earlier receipt may be outside the current history window.
    const links = buildEditedMessageLinks([message]);
    expect(links.editsByOriginalId.get("m1")).toEqual([message]);
    expect(links.editsByOriginalId.get(firstEditId)).toEqual([message]);
    expect(links.originalIdByEditId.get(secondEditId)).toBe(firstEditId);
  });
});
