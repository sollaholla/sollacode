import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { resolveWorkspaceRelativeFilePath } from "~/filePathDisplay";
import { extractToolChangeDiff } from "~/lib/toolChangeDiff";
import { WorkEntryEmptyFileChangeCard, WorkEntryFileChangeDiff } from "./WorkEntryFileChangeDiff";

describe("WorkEntryFileChangeDiff", () => {
  it("renders per-file header with clickable workspace file button and diff stats", () => {
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/repo/src/Header.tsx",
          Target: "<h1>Old</h1>\n",
          Replacement: "<h1>New</h1>\n<p>Sub</p>\n",
        },
      },
    });
    expect(diff).not.toBeNull();

    const html = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-1"
        diff={diff!}
        workspaceRoot="/Users/me/repo"
        threadRef={{
          environmentId: EnvironmentId.make("env-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        diffThemeName="pierre-dark"
        resolvedTheme="dark"
      />,
    );

    expect(html).toContain("data-work-file-change-diff");
    expect(html).toContain("repo/src/Header.tsx");
    expect(html).toContain('aria-label="Open src/Header.tsx in file editor"');
    expect(html).toContain("+2");
    expect(html).toContain("-1");
    // Single-file edits do not duplicate Copy patch with a footer Copy full patch button.
    expect(html).not.toContain('aria-label="Copy full patch"');
  });

  it("renders plain non-clickable path when file is outside workspaceRoot or deleted", () => {
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/outside/secret.ts",
          Target: "a\n",
          Replacement: "b\n",
        },
      },
    });
    expect(diff).not.toBeNull();

    const html = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-2"
        diff={diff!}
        workspaceRoot="/Users/me/repo"
        threadRef={{
          environmentId: EnvironmentId.make("env-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        diffThemeName="pierre-light"
        resolvedTheme="light"
      />,
    );

    expect(html).toContain("/outside/secret.ts");
    expect(html).not.toContain("in file editor");
  });

  it("surfaces failed edit output above the attempted diff with destructive styling", () => {
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/repo/src/Header.tsx",
          Target: "missing target\n",
          Replacement: "new\n",
        },
      },
    });
    expect(diff).not.toBeNull();

    const html = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-3"
        diff={diff!}
        workspaceRoot="/Users/me/repo"
        threadRef={{
          environmentId: EnvironmentId.make("env-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        diffThemeName="pierre-dark"
        resolvedTheme="dark"
        isFailed
        extraOutput="Target string not found in file"
      />,
    );

    const errorPos = html.indexOf("data-work-diff-extra-output");
    const pathPos = html.indexOf("repo/src/Header.tsx");
    expect(errorPos).toBeGreaterThan(-1);
    expect(pathPos).toBeGreaterThan(errorPos);
    expect(html).toContain("text-destructive");
  });

  it("prioritizes filename before directory in file headers", () => {
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/repo/crates/core/tests/all/actions.rs",
          Target: "fn a() {}\n",
          Replacement: "fn b() {}\n",
        },
      },
    });
    const html = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-filename-first"
        diff={diff!}
        workspaceRoot="/Users/me/repo"
        threadRef={null}
        diffThemeName="pierre-dark"
        resolvedTheme="dark"
      />,
    );
    const fileNamePos = html.indexOf(">actions.rs<");
    const dirPos = html.indexOf(">repo/crates/core/tests/all<");
    expect(fileNamePos).toBeGreaterThan(-1);
    expect(dirPos).toBeGreaterThan(fileNamePos);
  });

  it("clearly states when an edit had no added or removed lines or no recorded diff", () => {
    const noopDiff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/repo/src/actions.rs",
          Target: "same()\n",
          Replacement: "same()\n",
        },
      },
    });
    expect(noopDiff?.noChanges).toBe(true);
    const noopHtml = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-noop"
        diff={noopDiff!}
        workspaceRoot="/Users/me/repo"
        threadRef={null}
        diffThemeName="pierre-dark"
        resolvedTheme="dark"
      />,
    );
    expect(noopHtml).toContain("data-work-diff-no-changes");
    expect(noopHtml).toContain("No lines added or removed in this edit.");

    const emptyHtml = renderToStaticMarkup(
      <WorkEntryEmptyFileChangeCard
        changedFiles={["/Users/me/repo/src/actions.rs"]}
        workspaceRoot="/Users/me/repo"
        threadRef={null}
      />,
    );
    expect(emptyHtml).toContain("data-work-file-change-empty");
    expect(emptyHtml).toContain(">actions.rs<");
    expect(emptyHtml).toContain("No line changes were recorded for this edit.");
  });

  it("switches to progressive windowed diff rendering for thousands of edited lines", () => {
    const huge = Array.from({ length: 2_500 }, (_, i) => `pub const LINE_${i}: usize = ${i};`).join(
      "\n",
    );
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "write_file",
        arguments: {
          Path: "/Users/me/repo/src/generated.rs",
          Content: `${huge}\n`,
        },
      },
    });
    expect(diff).not.toBeNull();
    expect(diff?.additions).toBe(2_500);

    const html = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-huge"
        diff={diff!}
        workspaceRoot="/Users/me/repo"
        threadRef={null}
        diffThemeName="pierre-dark"
        resolvedTheme="dark"
      />,
    );
    expect(html).toContain('data-work-diff-windowed="true"');
    expect(html).toContain("+2.5k");
    expect(html).toContain("Show ");
    expect(html).toContain("preview truncated");
    // Mobile/touch must not create an inner vertical scroll trap; desktop fine-pointer keeps max-h-96.
    expect(html).toContain("sm:pointer-fine:max-h-96");
    expect(html).not.toContain('class="max-h-96 overflow-auto overscroll-contain"');
  });

  it("keeps compact diff wrappers vertically unconstrained on mobile/touch viewports", () => {
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/repo/src/Header.tsx",
          Target: "<h1>Old</h1>\n",
          Replacement: "<h1>New</h1>\n",
        },
      },
    });
    const html = renderToStaticMarkup(
      <WorkEntryFileChangeDiff
        workEntryId="work-mobile-scroll"
        diff={diff!}
        workspaceRoot="/Users/me/repo"
        threadRef={null}
        diffThemeName="pierre-dark"
        resolvedTheme="dark"
      />,
    );
    expect(html).toContain("sm:pointer-fine:max-h-96");
    expect(html).not.toContain('class="max-h-96 overflow-auto overscroll-contain"');
  });
});

describe("resolveWorkspaceRelativeFilePath", () => {
  it("confines paths strictly inside workspaceRoot across POSIX, Windows, home, and URI inputs", () => {
    expect(
      resolveWorkspaceRelativeFilePath("/Users/me/repo/src/Button.tsx:42", "/Users/me/repo"),
    ).toEqual({
      relativePath: "src/Button.tsx",
      line: 42,
    });
    expect(resolveWorkspaceRelativeFilePath("/outside/secret.ts", "/Users/me/repo")).toBeNull();
    expect(
      resolveWorkspaceRelativeFilePath("/Users/me/repo-other/a.ts", "/Users/me/repo"),
    ).toBeNull();
    // POSIX paths stay case-sensitive.
    expect(resolveWorkspaceRelativeFilePath("/Users/me/Repo/a.ts", "/Users/me/repo")).toBeNull();
    // Windows paths stay case-insensitive.
    expect(
      resolveWorkspaceRelativeFilePath("C:\\Work\\Repo\\src\\App.tsx:10", "c:/work/repo"),
    ).toEqual({
      relativePath: "src/App.tsx",
      line: 10,
    });
    // Reject traversal, home-relative, drive-relative, URIs, and NUL bytes.
    expect(resolveWorkspaceRelativeFilePath("../escape.ts", "/Users/me/repo")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("~/.ssh/id_rsa", "/Users/me/repo")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("~", "/Users/me/repo")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("C:relative/file.ts", "C:\\Work\\Repo")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("file:///etc/passwd", "/Users/me/repo")).toBeNull();
    expect(
      resolveWorkspaceRelativeFilePath("https://example.com/a.ts", "/Users/me/repo"),
    ).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("src/a.ts\0.png", "/Users/me/repo")).toBeNull();
  });
});
