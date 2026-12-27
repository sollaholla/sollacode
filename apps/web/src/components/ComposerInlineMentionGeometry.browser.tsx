import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Atom } from "effect/unstable/reactivity";
import { createRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../index.css";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  type TerminalContextDraft,
} from "../lib/terminalContext";
import { serverEnvironment } from "../state/server";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";
import { ChatComposer, type ChatComposerHandle, type ChatComposerProps } from "./chat/ChatComposer";
import { CHAT_REFERENCE_CHIP_CLASS_NAME, ReferenceChipContent } from "./chat/ReferenceChip";
import { TooltipProvider } from "./ui/tooltip";

const MOCK_CONFIG_ATOM = Atom.make({
  sollaToolMentions: [
    {
      category: "t3-preview",
      name: "preview_status",
      summary: "Inspect active preview tabs",
    },
    {
      category: "t3-preview",
      name: "extremely_long_tool_action_name_for_narrow_viewport_overflow_check",
      summary: "Long tool name to verify narrow composer truncation",
    },
  ],
});

const ENVIRONMENT_ID = EnvironmentId.make("env-composer-mention-test");

const LONG_TERMINAL_CONTEXT: TerminalContextDraft = {
  id: "term-ctx-1",
  threadId: ThreadId.make("thread-1"),
  terminalId: "term-1",
  terminalLabel: "Very Long Build Watcher Terminal Output Label Exceeding Mobile Width",
  lineStart: 1,
  lineEnd: 42,
  createdAt: "2026-01-01T00:00:00.000Z",
  text: "build output",
};

interface ChipCase {
  readonly id: string;
  readonly prompt: string;
  readonly terminalContexts?: ReadonlyArray<TerminalContextDraft>;
  readonly expectTruncatedAtDesktop?: boolean;
  readonly expectTruncatedAtPhone?: boolean;
}

const CHIP_CASES: ReadonlyArray<ChipCase> = [
  {
    id: "bare-short",
    prompt: "Need to fix inline @Blah badges in composer",
  },
  {
    id: "bare-long",
    prompt: "Check @VeryLongInlineMentionIdentifierWithoutSlashesThatExceedsPhoneWidth next",
    expectTruncatedAtPhone: true,
  },
  {
    id: "feature-vibe-browser",
    prompt: "Check @vibe and @browser badges in composer",
  },
  {
    id: "tool-short",
    prompt: "Run @t3-preview/preview_status now",
  },
  {
    id: "tool-long",
    prompt:
      "Run @t3-preview/extremely_long_tool_action_name_for_narrow_viewport_overflow_check now",
    expectTruncatedAtPhone: true,
  },
  {
    id: "file-short",
    prompt: "Inspect [index.ts](apps/web/src/index.ts) next",
  },
  {
    id: "file-long",
    prompt:
      "Inspect [extremely-long-component-filename-for-overflow-repro-testing.tsx](apps/web/src/components/extremely-long-component-filename-for-overflow-repro-testing.tsx) next",
    expectTruncatedAtPhone: true,
  },
  {
    id: "ref-chat-short",
    prompt: "Ask [Orbit API](solla://chat/thread-1) about this",
  },
  {
    id: "ref-chat-long",
    prompt:
      "Ask [Fix inline mention badges creating a really long oversized space or gap in composer](solla://chat/thread-2) about this",
    expectTruncatedAtDesktop: true,
    expectTruncatedAtPhone: true,
  },
  {
    id: "ref-project-long",
    prompt:
      "Check [Acme Monorepo Workspace With An Extraordinarily Long Project Title](solla://project/proj-1) next",
    expectTruncatedAtDesktop: true,
    expectTruncatedAtPhone: true,
  },
  {
    id: "ref-env-long",
    prompt:
      "Run on [Studio Mac Pro Workstation Environment With Very Long Label](solla://environment/env-1) now",
    expectTruncatedAtDesktop: true,
    expectTruncatedAtPhone: true,
  },
  {
    id: "ref-artifact-long",
    prompt:
      "Open [Architecture Design Review Report With A Very Long Title](solla://artifact/art-1?threadId=thread-1) now",
    expectTruncatedAtDesktop: true,
    expectTruncatedAtPhone: true,
  },
  {
    id: "ref-tab-long",
    prompt:
      "Review [Staging Deployment Preview Tab With A Very Long Page Title](solla://tab/tab-1?threadId=thread-1) now",
    expectTruncatedAtDesktop: true,
    expectTruncatedAtPhone: true,
  },
  {
    id: "skill-long",
    prompt: "Use $extremely-long-provider-skill-name-for-narrow-mobile-overflow-testing next",
    expectTruncatedAtPhone: true,
  },
  {
    id: "terminal-long",
    prompt: `Check ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} next`,
    terminalContexts: [LONG_TERMINAL_CONTEXT],
    expectTruncatedAtPhone: true,
  },
];

function getFirstTextNode(root: Node | null): Text | null {
  if (!root) return null;
  if (root.nodeType === Node.TEXT_NODE) return root as Text;
  for (const child of Array.from(root.childNodes)) {
    const found = getFirstTextNode(child);
    if (found) return found;
  }
  return null;
}

function getLastTextNode(root: Node | null): Text | null {
  if (!root) return null;
  if (root.nodeType === Node.TEXT_NODE) return root as Text;
  const children = Array.from(root.childNodes);
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const found = getLastTextNode(children[i] ?? null);
    if (found) return found;
  }
  return null;
}

function measureRangeRect(textNode: Text, start: number, end: number): DOMRect {
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  return range.getBoundingClientRect();
}

function measureSpaceWidth(editor: HTMLElement): number {
  const probe = document.createElement("span");
  probe.style.cssText = "position:fixed;visibility:hidden;white-space:pre;pointer-events:none;";
  const style = getComputedStyle(editor);
  probe.style.font = style.font;
  probe.textContent = "a a";
  document.body.appendChild(probe);
  const textNode = probe.firstChild as Text;
  const spaceRect = measureRangeRect(textNode, 1, 2);
  probe.remove();
  return spaceRect.width;
}

function measureCaseGeometry(editor: HTMLElement) {
  const editorRect = editor.getBoundingClientRect();
  const style = getComputedStyle(editor);
  const padLeft = Number.parseFloat(style.paddingLeft) || 0;
  const padRight = Number.parseFloat(style.paddingRight) || 0;
  const contentLeft = editorRect.left + padLeft;
  const contentRight = editorRect.right - padRight;
  const contentWidth = contentRight - contentLeft;
  const normalSpaceWidth = measureSpaceWidth(editor);
  const paragraph = editor.querySelector("p");
  const paragraphHeight = paragraph ? paragraph.getBoundingClientRect().height : editorRect.height;

  const wrappers = Array.from(editor.querySelectorAll<HTMLElement>(".composer-inline-chip"));
  const chips = wrappers.map((wrapper) => {
    const inner = wrapper.firstElementChild as HTMLElement | null;
    const label = inner?.querySelector<HTMLElement>(".truncate") ?? null;
    const wrapperRect = wrapper.getBoundingClientRect();
    const chipRect = (inner ?? wrapper).getBoundingClientRect();

    let gapBefore: number | null = null;
    let gapAfter: number | null = null;
    let sameLineAfter = false;

    const prevText = getLastTextNode(wrapper.previousSibling);
    if (prevText && prevText.data.length >= 2) {
      const trimmedEnd = prevText.data.trimEnd().length;
      if (trimmedEnd > 0) {
        const beforeWordRect = measureRangeRect(prevText, trimmedEnd - 1, trimmedEnd);
        if (Math.abs(beforeWordRect.top - chipRect.top) < 18) {
          gapBefore = chipRect.left - beforeWordRect.right;
        }
      }
    }

    const nextText = getFirstTextNode(wrapper.nextSibling);
    if (nextText && nextText.data.length >= 2) {
      const leadingSpaces = nextText.data.length - nextText.data.trimStart().length;
      if (leadingSpaces < nextText.data.length) {
        const afterWordRect = measureRangeRect(nextText, leadingSpaces, leadingSpaces + 1);
        sameLineAfter = Math.abs(afterWordRect.top - chipRect.top) < 18;
        if (sameLineAfter) {
          gapAfter = afterWordRect.left - chipRect.right;
        }
      }
    }

    return {
      text: (inner ?? wrapper).textContent ?? "",
      isStyledChip: inner !== null,
      isLabelTruncated: label !== null && label.scrollWidth > label.clientWidth + 1,
      wrapperWidth: Number(wrapperRect.width.toFixed(1)),
      wrapperHeight: Number(wrapperRect.height.toFixed(1)),
      chipWidth: Number(chipRect.width.toFixed(1)),
      chipHeight: Number(chipRect.height.toFixed(1)),
      wrapperGap: Number((wrapperRect.width - chipRect.width).toFixed(1)),
      overflowRight: Number(
        (Math.max(wrapperRect.right, chipRect.right) - contentRight).toFixed(1),
      ),
      gapBefore: gapBefore === null ? null : Number(gapBefore.toFixed(1)),
      gapAfter: gapAfter === null ? null : Number(gapAfter.toFixed(1)),
      sameLineAfter,
    };
  });

  return {
    contentWidth: Number(contentWidth.toFixed(1)),
    scrollWidth: editor.scrollWidth,
    clientWidth: editor.clientWidth,
    paragraphHeight: Number(paragraphHeight.toFixed(1)),
    normalSpaceWidth: Number(normalSpaceWidth.toFixed(2)),
    chips,
  };
}

function Harness(props: {
  readonly prompt: string;
  readonly terminalContexts?: ReadonlyArray<TerminalContextDraft> | undefined;
  readonly editorClassName?: string | undefined;
  readonly editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}) {
  const [value, setValue] = useState(props.prompt);
  const [cursor, setCursor] = useState(props.prompt.length);
  return (
    <TooltipProvider>
      <div className="rounded-lg border border-border bg-card px-2.5 py-1.5 text-foreground">
        <ComposerPromptEditor
          environmentId={ENVIRONMENT_ID}
          value={value}
          cursor={cursor}
          terminalContexts={props.terminalContexts ?? []}
          skills={[]}
          disabled={false}
          placeholder="Ask anything"
          {...(props.editorClassName !== undefined ? { className: props.editorClassName } : {})}
          onRemoveTerminalContext={() => {}}
          onChange={(nextValue, nextCursor) => {
            setValue(nextValue);
            setCursor(nextCursor);
          }}
          onPaste={() => {}}
          editorRef={props.editorRef}
        />
      </div>
    </TooltipProvider>
  );
}

describe("Composer inline @ mention badge geometry", () => {
  beforeEach(() => {
    vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(MOCK_CONFIG_ATOM as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps inline mention badges tightly inline without oversized gaps or overflow across desktop and phone widths", async () => {
    const shotPrefix = import.meta.env.VITE_CAPTURE_INLINE_MENTION_SHOTS;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const viewports = [
      {
        name: "desktop-760-light",
        width: 760,
        height: 1120,
        dark: false,
        editorClassName: "min-h-0 pr-9",
      },
      {
        name: "desktop-760-dark",
        width: 760,
        height: 1120,
        dark: true,
        editorClassName: "min-h-0 pr-9",
      },
      {
        name: "phone-430-light",
        width: 430,
        height: 1320,
        dark: false,
        editorClassName: "min-h-0 pr-10 sm:pr-9",
      },
      {
        name: "phone-390-light",
        width: 390,
        height: 1320,
        dark: false,
        editorClassName: "min-h-0 pr-10 sm:pr-9",
      },
      {
        name: "phone-320-cut-dark",
        width: 320,
        height: 1460,
        dark: true,
        editorClassName: "min-h-0 pr-24 sm:pr-24",
      },
    ] as const;

    const failures: string[] = [];

    try {
      for (const vp of viewports) {
        await page.viewport(vp.width, vp.height);
        document.documentElement.classList.toggle("dark", vp.dark);
        host.className = "w-full bg-background p-2 text-foreground space-y-1.5";

        const refs = CHIP_CASES.map(() => createRef<ComposerPromptEditorHandle | null>());
        root.render(
          <div key={vp.name} className="space-y-1.5">
            <div
              data-plain-baseline="true"
              className="rounded-lg border border-border bg-card px-2.5 py-1.5"
            >
              <div
                data-testid="plain-baseline-line"
                className="text-base leading-relaxed text-foreground sm:text-sm"
              >
                Need to fix inline plain badges in composer
              </div>
            </div>
            {CHIP_CASES.map((chipCase, idx) => (
              <div key={chipCase.id} data-case-id={chipCase.id}>
                <Harness
                  prompt={chipCase.prompt}
                  terminalContexts={chipCase.terminalContexts}
                  editorClassName={vp.editorClassName}
                  editorRef={refs[idx]!}
                />
              </div>
            ))}
            <div
              data-testid="sent-reference-chip-host"
              className="rounded-lg border border-border bg-card px-2.5 py-1.5 text-sm leading-relaxed"
            >
              <p className={vp.editorClassName}>
                Sent{" "}
                <span className={CHAT_REFERENCE_CHIP_CLASS_NAME} data-testid="sent-reference-chip">
                  <ReferenceChipContent
                    kind="chat"
                    title="Fix inline mention badges creating a really long oversized space or gap in composer"
                    selectable
                  />
                </span>{" "}
                message
              </p>
            </div>
          </div>,
        );

        await vi.waitFor(() => {
          expect(host.querySelectorAll(".composer-inline-chip").length).toBeGreaterThanOrEqual(
            CHIP_CASES.length,
          );
          expect(host.querySelectorAll("[data-solla-tool-mention]").length).toBeGreaterThanOrEqual(
            2,
          );
        });

        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        if (shotPrefix) {
          await page.screenshot({
            path: `../../../../.solla-cache/inline-mention-badges/${shotPrefix}-${vp.name}.png`,
          });
        }

        const plainHeight = host
          .querySelector<HTMLElement>('[data-testid="plain-baseline-line"]')!
          .getBoundingClientRect().height;

        // Sent-message reference chips keep responsive min(100%, 15rem) truncation
        const sentHost = host.querySelector<HTMLElement>(
          '[data-testid="sent-reference-chip-host"] p',
        )!;
        const sentChip = host.querySelector<HTMLElement>('[data-testid="sent-reference-chip"]')!;
        const sentHostStyle = getComputedStyle(sentHost);
        const sentContentWidth =
          sentHost.getBoundingClientRect().width -
          (Number.parseFloat(sentHostStyle.paddingLeft) || 0) -
          (Number.parseFloat(sentHostStyle.paddingRight) || 0);
        const sentChipRect = sentChip.getBoundingClientRect();
        if (sentChipRect.width > Math.min(sentContentWidth, 240) + 1) {
          failures.push(
            `${vp.name}:sent-reference-chip width=${sentChipRect.width.toFixed(1)}px > min(${sentContentWidth.toFixed(1)}, 240)`,
          );
        }

        for (const chipCase of CHIP_CASES) {
          const caseHost = host.querySelector<HTMLElement>(`[data-case-id="${chipCase.id}"]`)!;
          const editor = caseHost.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
          const m = measureCaseGeometry(editor);

          if (m.chips.length === 0) {
            failures.push(`${vp.name}:${chipCase.id} rendered 0 chips`);
            continue;
          }
          if (m.scrollWidth > m.clientWidth + 1) {
            failures.push(
              `${vp.name}:${chipCase.id} editor scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}`,
            );
          }

          for (const chip of m.chips) {
            if (!chip.isStyledChip) {
              failures.push(`${vp.name}:${chipCase.id} (${chip.text}) did not render styled chip`);
            }
            if (Math.abs(chip.wrapperGap) > 1) {
              failures.push(
                `${vp.name}:${chipCase.id} (${chip.text}) wrapperGap=${chip.wrapperGap}px (wrapper=${chip.wrapperWidth}px chip=${chip.chipWidth}px)`,
              );
            }
            if (chip.chipHeight > 26 || chip.wrapperHeight > 26) {
              failures.push(
                `${vp.name}:${chipCase.id} (${chip.text}) height=${chip.chipHeight}/${chip.wrapperHeight}px > 26px`,
              );
            }
            if (chip.overflowRight > 1) {
              failures.push(
                `${vp.name}:${chipCase.id} (${chip.text}) overflowRight=${chip.overflowRight}px (contentWidth=${m.contentWidth}px)`,
              );
            }
            if (
              chip.gapBefore !== null &&
              (chip.gapBefore < 0 || chip.gapBefore > m.normalSpaceWidth * 3.5)
            ) {
              failures.push(
                `${vp.name}:${chipCase.id} (${chip.text}) gapBefore=${chip.gapBefore}px (space=${m.normalSpaceWidth}px)`,
              );
            }
            if (
              chip.gapAfter !== null &&
              (chip.gapAfter < 0 || chip.gapAfter > m.normalSpaceWidth * 3.5)
            ) {
              failures.push(
                `${vp.name}:${chipCase.id} (${chip.text}) gapAfter=${chip.gapAfter}px (space=${m.normalSpaceWidth}px)`,
              );
            }
          }

          if (
            vp.width >= 760 &&
            !chipCase.expectTruncatedAtPhone &&
            m.chips.every((c) => c.sameLineAfter)
          ) {
            if (m.paragraphHeight > plainHeight + 6) {
              failures.push(
                `${vp.name}:${chipCase.id} paragraphHeight=${m.paragraphHeight}px vs plain=${plainHeight.toFixed(1)}px`,
              );
            }
          }

          if (vp.width >= 760 && chipCase.expectTruncatedAtDesktop) {
            const first = m.chips[0]!;
            if (!first.sameLineAfter) {
              failures.push(`${vp.name}:${chipCase.id} trailing word wrapped off desktop line`);
            }
            if (first.chipWidth > 241) {
              failures.push(`${vp.name}:${chipCase.id} chipWidth=${first.chipWidth}px > 241px`);
            }
            if (!first.isLabelTruncated) {
              failures.push(`${vp.name}:${chipCase.id} expected desktop ellipsis truncation`);
            }
          }

          if (vp.width <= 390 && chipCase.expectTruncatedAtPhone) {
            const first = m.chips[0]!;
            if (!first.isLabelTruncated) {
              failures.push(`${vp.name}:${chipCase.id} expected phone ellipsis truncation`);
            }
          }
        }
      }
      expect(failures, failures.join("\n")).toEqual([]);
    } finally {
      document.documentElement.classList.remove("dark");
      root.unmount();
      host.remove();
    }
  });

  it("renders native iOS composer inline mentions without gap or horizontal overflow", async () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Version/18.6 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const prompt =
      "Ask [Fix inline mention badges creating an oversized gap in composer](solla://chat/thread-2) and @Blah about @vibe next";

    try {
      for (const width of [320, 390]) {
        await page.viewport(width, 400);
        host.className = "w-full bg-background p-3 text-foreground";
        root.render(
          <div key={width} className="rounded-lg border border-border bg-card p-3">
            <ComposerPromptEditor
              environmentId={ENVIRONMENT_ID}
              value={prompt}
              cursor={prompt.length}
              terminalContexts={[]}
              skills={[]}
              disabled={false}
              placeholder="Ask anything"
              className="pr-10"
              onRemoveTerminalContext={() => {}}
              onChange={() => {}}
              onPaste={() => {}}
              editorRef={editorRef}
            />
          </div>,
        );

        await vi.waitFor(() => {
          expect(host.querySelector('[data-native-ios-editor="true"]')).not.toBeNull();
          expect(host.querySelector('[data-composer-reference-kind="chat"]')).not.toBeNull();
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
        const overlay = host.querySelector<HTMLElement>(
          '[data-native-composer-inline-mentions="true"]',
        )!;
        const chip = host.querySelector<HTMLElement>('[data-composer-reference-kind="chat"]')!;
        const chipStyle = getComputedStyle(chip);
        expect(chipStyle.paddingLeft).toBe("0px");
        expect(chipStyle.paddingRight).toBe("0px");
        expect(chipStyle.marginLeft).toBe("0px");
        expect(chipStyle.marginRight).toBe("0px");
        expect(textarea.scrollWidth).toBeLessThanOrEqual(textarea.clientWidth + 1);
        expect(overlay.scrollWidth).toBeLessThanOrEqual(overlay.clientWidth + 1);
        expect(
          Math.abs(overlay.getBoundingClientRect().width - textarea.getBoundingClientRect().width),
        ).toBeLessThanOrEqual(1);
      }
    } finally {
      vi.unstubAllGlobals();
      root.unmount();
      host.remove();
    }
  });

  it("preserves arrow navigation, backspace deletion, selection highlight bounds, paste, and tooltip display", async () => {
    const shotPrefix = import.meta.env.VITE_CAPTURE_INLINE_MENTION_SHOTS;
    await page.viewport(760, 560);
    document.documentElement.classList.remove("dark");
    const host = document.createElement("div");
    host.className = "w-full bg-background p-4 text-foreground";
    document.body.appendChild(host);
    const root = createRoot(host);
    const editorRef = createRef<ComposerPromptEditorHandle | null>();
    const longRef =
      "[Fix inline mention badges creating a really long oversized space or gap in composer](solla://chat/thread-2)";
    const initialPrompt = `Check ${longRef} and @Blah next`;

    try {
      root.render(<Harness prompt={initialPrompt} editorClassName="pr-9" editorRef={editorRef} />);

      await vi.waitFor(() => {
        expect(host.querySelectorAll(".composer-inline-chip").length).toBe(2);
      });

      const editor = host.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
      const wrappers = Array.from(editor.querySelectorAll<HTMLElement>(".composer-inline-chip"));
      const refWrapper = wrappers[0]!;
      const refChip = refWrapper.firstElementChild as HTMLElement;

      // Tooltip opens on hover over the reference badge
      await userEvent.hover(refChip);
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
            "Fix inline mention badges creating a really long oversized space or gap in composer",
          );
        },
        { timeout: 3000 },
      );
      await userEvent.unhover(refChip);

      // Select all text via real user interaction so Lexical focus & selection update
      await userEvent.click(editor);
      await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");

      await vi.waitFor(() => {
        expect(refWrapper.getAttribute("data-composer-chip-selected")).toBe("true");
      });

      if (shotPrefix) {
        await page.screenshot({
          path: `../../../../.solla-cache/inline-mention-badges/${shotPrefix}-selected.png`,
        });
      }

      const selectedWrapperRect = refWrapper.getBoundingClientRect();
      const selectedChipRect = refChip.getBoundingClientRect();
      expect(Math.abs(selectedWrapperRect.width - selectedChipRect.width)).toBeLessThanOrEqual(1);

      // Cursor navigation (ArrowLeft / ArrowRight) and Backspace deletion around @Blah
      const afterBlahCollapsed = "Check ".length + 1 + " and ".length + 1;
      editorRef.current!.focusAt(afterBlahCollapsed);
      expect(editorRef.current!.readSnapshot().cursor).toBe(afterBlahCollapsed);

      await userEvent.keyboard("{ArrowLeft}");
      await vi.waitFor(() => {
        expect(editorRef.current!.readSnapshot().cursor).toBe(afterBlahCollapsed - 1);
      });
      await userEvent.keyboard("{ArrowRight}");
      await vi.waitFor(() => {
        expect(editorRef.current!.readSnapshot().cursor).toBe(afterBlahCollapsed);
      });

      // Backspace removes @Blah cleanly as one token
      await userEvent.keyboard("{Backspace}");
      await vi.waitFor(() => {
        expect(host.querySelectorAll(".composer-inline-chip").length).toBe(1);
      });
      expect(editorRef.current!.readSnapshot().value).toBe(`Check ${longRef} and  next`);

      // Paste a mention token at the end without duplicate spaces
      editorRef.current!.focusAtEnd();
      const dt = new DataTransfer();
      dt.setData("text/plain", "@vibe");
      editor.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }),
      );
      await vi.waitFor(() => {
        expect(host.querySelectorAll(".composer-inline-chip").length).toBe(2);
      });
      expect(editorRef.current!.readSnapshot().value).toBe(`Check ${longRef} and  next @vibe `);
    } finally {
      root.unmount();
      host.remove();
    }
  });

  it("inserts @ command-menu mentions with a single trailing space and tight inline geometry", async () => {
    await page.viewport(760, 560);
    document.documentElement.classList.remove("dark");
    const host = document.createElement("div");
    host.className =
      "flex min-h-[520px] w-full flex-col justify-end bg-background p-4 text-foreground";
    document.body.appendChild(host);
    const root = createRoot(host);
    const threadId = ThreadId.make("mention-menu-test");
    const target = scopeThreadRef(ENVIRONMENT_ID, threadId);
    const draftStore = useComposerDraftStore.getState();
    draftStore.setPrompt(target, "");
    const composerRef: { current: ChatComposerHandle | null } = { current: null };
    const composerProps = {
      environmentId: ENVIRONMENT_ID,
      composerDraftTarget: target,
      routeThreadRef: target,
      routeKind: "server",
      activeThreadId: threadId,
      activeThreadEnvironmentId: ENVIRONMENT_ID,
      isServerThread: true,
      forceExpandedOnMobile: true,
      planSidebarLabel: "Plan",
      phase: "idle",
      activePendingApproval: null,
      pendingApprovals: [],
      pendingUserInputs: [],
      activePendingProgress: null,
      activePendingDraftAnswers: {},
      respondingRequestIds: [],
      respondingUserInputRequestIds: [],
      activeProposedPlan: null,
      sidebarProposedPlan: null,
      activePlan: null,
      lockedProvider: null,
      providerStatuses: [
        {
          driver: "codex",
          instanceId: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
      activeProviderAccountSwitch: null,
      environmentUnavailable: null,
      sendDisabledReason: null,
      pushToTalkStatus: null,
      keybindings: [],
      settings: DEFAULT_UNIFIED_SETTINGS,
      runtimeMode: "full-access",
      interactionMode: "default",
      resolvedTheme: "light",
      composerRef,
      promptRef: { current: "" },
      composerImagesRef: { current: [] },
      composerTerminalContextsRef: { current: [] },
      composerElementContextsRef: { current: [] },
      onSend: vi.fn((event?: { preventDefault(): void }) => event?.preventDefault()),
      scheduleComposerFocus: vi.fn(),
      setThreadError: vi.fn(),
    } as unknown as ChatComposerProps;

    try {
      root.render(
        <TooltipProvider>
          <ChatComposer {...composerProps} />
        </TooltipProvider>,
      );

      const chatEditor = await vi.waitFor(() => {
        const el = host.querySelector<HTMLElement>(
          '[data-chat-composer-form="true"] [data-testid="composer-editor"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });

      await userEvent.click(chatEditor);
      await userEvent.keyboard("Check @vi");
      const vibeItem = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-composer-item-id="solla-feature:vibe"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });
      await userEvent.click(vibeItem);

      await vi.waitFor(() => {
        expect(composerRef.current?.readSnapshot().value).toBe("Check @vibe ");
        expect(chatEditor.querySelectorAll(".composer-inline-chip").length).toBe(1);
      });
      expect(composerRef.current?.readSnapshot().cursor).toBe("Check ".length + 1 + 1);

      await userEvent.keyboard("now");
      await vi.waitFor(() => {
        expect(composerRef.current?.readSnapshot().value).toBe("Check @vibe now");
      });
      const menuGeometry = measureCaseGeometry(chatEditor);
      expect(menuGeometry.chips.length).toBe(1);
      expect(Math.abs(menuGeometry.chips[0]!.wrapperGap)).toBeLessThanOrEqual(1);
      expect(menuGeometry.chips[0]!.gapBefore!).toBeLessThanOrEqual(
        menuGeometry.normalSpaceWidth * 3.5,
      );
      expect(menuGeometry.chips[0]!.gapAfter!).toBeLessThanOrEqual(
        menuGeometry.normalSpaceWidth * 3.5,
      );
    } finally {
      draftStore.setPrompt(target, "");
      root.unmount();
      host.remove();
    }
  });
});
