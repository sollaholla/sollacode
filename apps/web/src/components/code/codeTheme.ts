import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const DARK_HIGHLIGHT_STYLE = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword], color: "#c792ea" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#82aaff" },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: "#ffcb6b" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#c3e88d" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#f78c6c" },
  { tag: [t.propertyName, t.attributeName], color: "#89ddff" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "#e4e4e7" },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    color: "#71717a",
    fontStyle: "italic",
  },
  { tag: [t.operator, t.punctuation, t.separator], color: "#89ddff" },
  { tag: [t.heading], color: "#82aaff", fontWeight: "600" },
  { tag: [t.link, t.url], color: "#89ddff", textDecoration: "underline" },
  { tag: [t.strong], fontWeight: "600" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.invalid], color: "#ff5370", textDecoration: "underline wavy" },
]);

const LIGHT_HIGHLIGHT_STYLE = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword], color: "#7c3aed" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#2563eb" },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: "#b45309" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#15803d" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#c2410c" },
  { tag: [t.propertyName, t.attributeName], color: "#0369a1" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "#18181b" },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    color: "#71717a",
    fontStyle: "italic",
  },
  { tag: [t.operator, t.punctuation, t.separator], color: "#0e7490" },
  { tag: [t.heading], color: "#1d4ed8", fontWeight: "600" },
  { tag: [t.link, t.url], color: "#0284c7", textDecoration: "underline" },
  { tag: [t.strong], fontWeight: "600" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.invalid], color: "#dc2626", textDecoration: "underline wavy" },
]);

function createBaseEditorTheme(isDark: boolean, compactMobile: boolean): Extension {
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        backgroundColor: "var(--background)",
        color: "var(--foreground)",
        fontSize: compactMobile ? "13.5px" : "12.5px",
        fontFamily: "var(--font-mono)",
      },
      ".cm-scroller": {
        overflow: "auto",
        fontFamily: "var(--font-mono)",
        lineHeight: compactMobile ? "1.55" : "1.6",
        WebkitOverflowScrolling: "touch",
      },
      ".cm-content": {
        caretColor: "var(--foreground)",
        padding: compactMobile ? "8px 8px 120px 0" : "8px 0 40px 0",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--foreground)",
        borderLeftWidth: compactMobile ? "2px" : "1.5px",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        {
          backgroundColor: isDark ? "rgba(217, 165, 67, 0.24)" : "rgba(217, 165, 67, 0.28)",
        },
      ".cm-selectionMatch": {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(0, 0, 0, 0.08)",
        borderRadius: "2px",
      },
      ".cm-activeLine": {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.035)" : "rgba(0, 0, 0, 0.03)",
      },
      ".cm-activeLineGutter": {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.045)" : "rgba(0, 0, 0, 0.04)",
        color: "var(--foreground)",
      },
      ".cm-gutters": {
        backgroundColor: "var(--background)",
        color: "var(--muted-foreground)",
        borderRight: "1px solid var(--border)",
        userSelect: "none",
      },
      ".cm-lineNumbers .cm-gutterElement": {
        padding: compactMobile ? "0 5px 0 3px" : "0 8px 0 4px",
        minWidth: compactMobile ? "26px" : "34px",
        fontSize: compactMobile ? "10.5px" : "11px",
        opacity: "0.75",
      },
      ".cm-foldGutter .cm-gutterElement": {
        padding: "0 3px",
        cursor: "pointer",
        opacity: "0.65",
      },
      ".cm-foldGutter .cm-gutterElement:hover": {
        opacity: "1",
      },
      ".cm-breakpoint-gutter": {
        width: "16px",
        cursor: "pointer",
      },
      ".cm-breakpoint-gutter .cm-gutterElement": {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "0",
      },
      ".cm-breakpoint-dot": {
        width: "8px",
        height: "8px",
        borderRadius: "9999px",
        backgroundColor: "#ef4444",
        display: "inline-block",
      },
      ".cm-breakpoint-dot-disabled": {
        width: "8px",
        height: "8px",
        borderRadius: "9999px",
        border: "1.5px solid #ef4444",
        backgroundColor: "transparent",
        display: "inline-block",
      },
      ".cm-breakpoint-dot-conditional": {
        width: "8px",
        height: "8px",
        borderRadius: "9999px",
        backgroundColor: "#f59e0b",
        boxShadow: "0 0 0 1.5px #ef4444",
        display: "inline-block",
      },
      ".cm-debug-active-line": {
        backgroundColor: isDark ? "rgba(245, 158, 11, 0.22)" : "rgba(245, 158, 11, 0.25)",
      },
      ".cm-git-diff-gutter": {
        width: "4px",
      },
      ".cm-git-diff-gutter .cm-gutterElement": {
        padding: "0",
        display: "flex",
        alignItems: "stretch",
      },
      ".cm-git-diff-bar": {
        width: "3px",
        borderRadius: "1px",
      },
      ".cm-git-diff-added": { backgroundColor: "#22c55e" },
      ".cm-git-diff-modified": { backgroundColor: "#3b82f6" },
      ".cm-git-diff-deleted": { backgroundColor: "#ef4444", height: "3px", alignSelf: "flex-end" },
      ".cm-inline-blame-widget": {
        marginLeft: compactMobile ? "14px" : "28px",
        color: "var(--muted-foreground)",
        fontSize: "11px",
        fontFamily: "var(--font-sans)",
        userSelect: "none",
        cursor: "pointer",
      },
      ".cm-inline-blame-widget:hover": {
        color: "var(--foreground)",
        textDecoration: "underline",
      },
      ".cm-blame-gutter": {
        maxWidth: "175px",
        borderRight: "1px solid var(--border)",
        fontSize: "10.5px",
        fontFamily: "var(--font-sans)",
        color: "var(--muted-foreground)",
      },
      ".cm-blame-gutter .cm-gutterElement": {
        padding: "0 8px",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
      ".cm-tooltip": {
        backgroundColor: "var(--popover)",
        color: "var(--popover-foreground)",
        border: "1px solid var(--border)",
        borderRadius: "8px",
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.28)",
        overflow: "hidden",
        fontFamily: "var(--font-sans)",
        fontSize: compactMobile ? "13px" : "12px",
        ...(compactMobile ? { maxWidth: "calc(100vw - 24px)" } : {}),
      },
      ".cm-tooltip-autocomplete > ul": {
        fontFamily: "var(--font-mono)",
        fontSize: compactMobile ? "13px" : "12px",
        maxHeight: compactMobile ? "190px" : "240px",
      },
      ".cm-tooltip-autocomplete ul li": {
        padding: compactMobile ? "7px 10px" : "3px 8px",
      },
      ".cm-tooltip-autocomplete ul li[aria-selected]": {
        backgroundColor: "var(--accent)",
        color: "var(--accent-foreground)",
      },
      ".cm-panels": {
        backgroundColor: "var(--background)",
        color: "var(--foreground)",
        borderColor: "var(--border)",
      },
      ".cm-search": {
        padding: compactMobile ? "8px 10px" : "6px 10px",
        fontFamily: "var(--font-sans)",
        fontSize: compactMobile ? "13px" : "12px",
        display: "flex",
        flexWrap: "wrap",
        gap: compactMobile ? "6px" : "4px",
        alignItems: "center",
      },
      ".cm-search input": {
        backgroundColor: "var(--card)",
        color: "var(--foreground)",
        border: "1px solid var(--border)",
        borderRadius: "6px",
        padding: compactMobile ? "6px 8px" : "2px 6px",
        // Keep >= 16px on mobile touch devices so iOS Safari never auto-zooms on focus.
        fontSize: compactMobile ? "16px" : "12px",
        ...(compactMobile ? { minHeight: "34px" } : {}),
      },
      ".cm-search button": {
        backgroundColor: "var(--card)",
        color: "var(--foreground)",
        border: "1px solid var(--border)",
        borderRadius: "6px",
        padding: compactMobile ? "5px 10px" : "2px 6px",
        fontSize: compactMobile ? "12.5px" : "12px",
        ...(compactMobile ? { minHeight: "32px" } : {}),
      },
      ".cm-search button:hover": {
        backgroundColor: "var(--accent)",
      },
      ".cm-lintRange-error": {
        backgroundImage: "none",
        textDecoration: "underline wavy #ef4444",
      },
      ".cm-lintRange-warning": {
        backgroundImage: "none",
        textDecoration: "underline wavy #f59e0b",
      },
      ".cm-lintRange-info": {
        backgroundImage: "none",
        textDecoration: "underline dotted #3b82f6",
      },
      ".cm-matchingBracket": {
        backgroundColor: isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.1)",
        outline: isDark ? "1px solid rgba(255, 255, 255, 0.22)" : "1px solid rgba(0, 0, 0, 0.2)",
        borderRadius: "2px",
      },
    },
    { dark: isDark },
  );
}

const DARK_DESKTOP_THEME_EXT = [
  createBaseEditorTheme(true, false),
  syntaxHighlighting(DARK_HIGHLIGHT_STYLE),
];
const LIGHT_DESKTOP_THEME_EXT = [
  createBaseEditorTheme(false, false),
  syntaxHighlighting(LIGHT_HIGHLIGHT_STYLE),
];
const DARK_MOBILE_THEME_EXT = [
  createBaseEditorTheme(true, true),
  syntaxHighlighting(DARK_HIGHLIGHT_STYLE),
];
const LIGHT_MOBILE_THEME_EXT = [
  createBaseEditorTheme(false, true),
  syntaxHighlighting(LIGHT_HIGHLIGHT_STYLE),
];

export function getCodeEditorThemeExtension(
  theme: "light" | "dark",
  compactMobile = false,
): Extension {
  if (compactMobile) {
    return theme === "dark" ? DARK_MOBILE_THEME_EXT : LIGHT_MOBILE_THEME_EXT;
  }
  return theme === "dark" ? DARK_DESKTOP_THEME_EXT : LIGHT_DESKTOP_THEME_EXT;
}
