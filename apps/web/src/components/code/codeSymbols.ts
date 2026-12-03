import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";

import type { CodeLanguageId } from "./languageRegistry";

export type CodeSymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "method"
  | "variable"
  | "enum"
  | "heading"
  | "property";

export interface CodeDocumentSymbol {
  readonly name: string;
  readonly kind: CodeSymbolKind;
  readonly line: number;
  readonly detail?: string | undefined;
}

const LANGUAGE_KEYWORDS: Readonly<Partial<Record<CodeLanguageId, ReadonlyArray<string>>>> = {
  typescript: [
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "declare",
    "default",
    "delete",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "from",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "infer",
    "instanceof",
    "interface",
    "keyof",
    "let",
    "namespace",
    "new",
    "null",
    "override",
    "private",
    "protected",
    "public",
    "readonly",
    "return",
    "satisfies",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "unknown",
    "void",
    "while",
    "yield",
  ],
  tsx: [
    "async",
    "await",
    "class",
    "const",
    "export",
    "extends",
    "false",
    "function",
    "if",
    "import",
    "interface",
    "let",
    "null",
    "readonly",
    "return",
    "satisfies",
    "true",
    "type",
    "undefined",
    "useCallback",
    "useEffect",
    "useMemo",
    "useRef",
    "useState",
  ],
  javascript: [
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "default",
    "delete",
    "else",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "from",
    "function",
    "if",
    "import",
    "in",
    "instanceof",
    "let",
    "new",
    "null",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "undefined",
    "while",
    "yield",
  ],
  jsx: [
    "async",
    "await",
    "class",
    "const",
    "export",
    "false",
    "function",
    "if",
    "import",
    "let",
    "null",
    "return",
    "true",
    "undefined",
    "useCallback",
    "useEffect",
    "useMemo",
    "useRef",
    "useState",
  ],
  python: [
    "and",
    "as",
    "assert",
    "async",
    "await",
    "break",
    "class",
    "continue",
    "def",
    "del",
    "elif",
    "else",
    "except",
    "False",
    "finally",
    "for",
    "from",
    "global",
    "if",
    "import",
    "in",
    "is",
    "lambda",
    "match",
    "None",
    "nonlocal",
    "not",
    "or",
    "pass",
    "raise",
    "return",
    "True",
    "try",
    "while",
    "with",
    "yield",
  ],
  rust: [
    "as",
    "async",
    "await",
    "break",
    "const",
    "continue",
    "crate",
    "dyn",
    "else",
    "enum",
    "extern",
    "false",
    "fn",
    "for",
    "if",
    "impl",
    "in",
    "let",
    "loop",
    "match",
    "mod",
    "move",
    "mut",
    "pub",
    "ref",
    "return",
    "self",
    "Self",
    "static",
    "struct",
    "super",
    "trait",
    "true",
    "type",
    "unsafe",
    "use",
    "where",
    "while",
  ],
  go: [
    "break",
    "case",
    "chan",
    "const",
    "continue",
    "default",
    "defer",
    "else",
    "fallthrough",
    "for",
    "func",
    "go",
    "goto",
    "if",
    "import",
    "interface",
    "map",
    "package",
    "range",
    "return",
    "select",
    "struct",
    "switch",
    "type",
    "var",
    "nil",
    "true",
    "false",
    "error",
  ],
  cpp: [
    "auto",
    "bool",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "constexpr",
    "continue",
    "default",
    "delete",
    "else",
    "enum",
    "explicit",
    "false",
    "for",
    "if",
    "inline",
    "namespace",
    "new",
    "noexcept",
    "nullptr",
    "override",
    "private",
    "protected",
    "public",
    "return",
    "sizeof",
    "static",
    "struct",
    "switch",
    "template",
    "this",
    "throw",
    "true",
    "try",
    "typename",
    "using",
    "virtual",
    "void",
    "while",
  ],
  c: [
    "auto",
    "break",
    "case",
    "char",
    "const",
    "continue",
    "default",
    "do",
    "double",
    "else",
    "enum",
    "extern",
    "float",
    "for",
    "if",
    "inline",
    "int",
    "long",
    "return",
    "short",
    "signed",
    "sizeof",
    "static",
    "struct",
    "switch",
    "typedef",
    "union",
    "unsigned",
    "void",
    "while",
  ],
  java: [
    "abstract",
    "boolean",
    "break",
    "case",
    "catch",
    "class",
    "continue",
    "default",
    "else",
    "enum",
    "extends",
    "false",
    "final",
    "finally",
    "for",
    "if",
    "implements",
    "import",
    "interface",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "record",
    "return",
    "sealed",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "throws",
    "true",
    "try",
    "var",
    "void",
    "while",
  ],
  swift: [
    "actor",
    "async",
    "await",
    "case",
    "class",
    "deinit",
    "else",
    "enum",
    "extension",
    "false",
    "for",
    "func",
    "guard",
    "if",
    "import",
    "in",
    "init",
    "let",
    "nil",
    "override",
    "private",
    "protocol",
    "public",
    "return",
    "self",
    "static",
    "struct",
    "switch",
    "throw",
    "throws",
    "true",
    "try",
    "var",
    "where",
    "while",
  ],
  sql: [
    "SELECT",
    "FROM",
    "WHERE",
    "JOIN",
    "LEFT",
    "INNER",
    "ON",
    "GROUP",
    "BY",
    "ORDER",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "INSERT",
    "INTO",
    "VALUES",
    "UPDATE",
    "SET",
    "DELETE",
    "CREATE",
    "TABLE",
    "INDEX",
    "ALTER",
    "DROP",
    "DISTINCT",
    "AS",
    "AND",
    "OR",
    "NOT",
    "NULL",
  ],
};

/**
 * Extracts a fast, language-aware structural symbol outline for the Outline sidebar,
 * Breadcrumb active-symbol display, Go-to-Symbol dialog, and instant Tier-1 autocomplete.
 */
export function extractDocumentSymbols(
  contents: string,
  languageId: CodeLanguageId,
): ReadonlyArray<CodeDocumentSymbol> {
  const symbols: CodeDocumentSymbol[] = [];
  const lines = contents.split("\n");
  const maxLines = Math.min(lines.length, 25_000);

  for (let index = 0; index < maxLines; index += 1) {
    const lineNumber = index + 1;
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    if (languageId === "markdown") {
      const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
      if (heading) {
        symbols.push({
          name: heading[2]!,
          kind: "heading",
          line: lineNumber,
          detail: `H${heading[1]!.length}`,
        });
      }
      continue;
    }

    if (languageId === "json") {
      const prop = /^ {2}"([^"]+)"\s*:/.exec(raw);
      if (prop) {
        symbols.push({ name: prop[1]!, kind: "property", line: lineNumber });
      }
      continue;
    }

    if (languageId === "yaml" || languageId === "toml") {
      const prop = /^([A-Za-z0-9_.-]+)\s*[:=]/.exec(raw);
      if (prop) {
        symbols.push({ name: prop[1]!, kind: "property", line: lineNumber });
      }
      continue;
    }

    if (languageId === "python") {
      const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (defMatch) {
        symbols.push({
          name: defMatch[1]!,
          kind: raw.startsWith(" ") || raw.startsWith("\t") ? "method" : "function",
          line: lineNumber,
        });
        continue;
      }
      const clsMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (clsMatch) {
        symbols.push({ name: clsMatch[1]!, kind: "class", line: lineNumber });
      }
      continue;
    }

    if (languageId === "rust") {
      const fnMatch =
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
          trimmed,
        );
      if (fnMatch) {
        symbols.push({ name: fnMatch[1]!, kind: "function", line: lineNumber });
        continue;
      }
      const typeMatch =
        /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
          trimmed,
        );
      if (typeMatch) {
        const kw = typeMatch[1]!;
        symbols.push({
          name: typeMatch[2]!,
          kind:
            kw === "enum"
              ? "enum"
              : kw === "trait"
                ? "interface"
                : kw === "struct"
                  ? "class"
                  : "type",
          line: lineNumber,
          detail: kw,
        });
      }
      continue;
    }

    if (languageId === "go") {
      const funcMatch = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (funcMatch) {
        symbols.push({
          name: funcMatch[1]!,
          kind: trimmed.startsWith("func (") ? "method" : "function",
          line: lineNumber,
        });
        continue;
      }
      const typeMatch = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface|[^\s]+)/.exec(
        trimmed,
      );
      if (typeMatch) {
        symbols.push({
          name: typeMatch[1]!,
          kind:
            typeMatch[2] === "interface"
              ? "interface"
              : typeMatch[2] === "struct"
                ? "class"
                : "type",
          line: lineNumber,
        });
      }
      continue;
    }

    // TypeScript / JavaScript / Java / C# / Swift / Kotlin / C++ / PHP default patterns
    const fnMatch =
      /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
        trimmed,
      );
    if (fnMatch) {
      symbols.push({ name: fnMatch[1]!, kind: "function", line: lineNumber });
      continue;
    }

    const classMatch =
      /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?(?:final\s+|sealed\s+)?(?:class|struct|actor)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
        trimmed,
      );
    if (classMatch) {
      symbols.push({ name: classMatch[1]!, kind: "class", line: lineNumber });
      continue;
    }

    const ifaceMatch =
      /^(?:export\s+)?(?:declare\s+)?(?:interface|protocol)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
        trimmed,
      );
    if (ifaceMatch) {
      symbols.push({ name: ifaceMatch[1]!, kind: "interface", line: lineNumber });
      continue;
    }

    const typeMatch =
      /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<|=)/.exec(trimmed);
    if (typeMatch) {
      symbols.push({ name: typeMatch[1]!, kind: "type", line: lineNumber });
      continue;
    }

    const enumMatch =
      /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
    if (enumMatch) {
      symbols.push({ name: enumMatch[1]!, kind: "enum", line: lineNumber });
      continue;
    }

    const exportedConst =
      /^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[A-Za-z0-9_$]+\s*=>|function\b)/.exec(
        trimmed,
      );
    if (exportedConst) {
      symbols.push({ name: exportedConst[1]!, kind: "function", line: lineNumber });
      continue;
    }

    const topConst = /^export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(trimmed);
    if (topConst) {
      symbols.push({ name: topConst[1]!, kind: "variable", line: lineNumber });
      continue;
    }

    if (languageId === "css" || languageId === "scss") {
      const selector = /^([.#@][A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_.#:-]+)?)\s*\{/.exec(trimmed);
      if (selector) {
        symbols.push({ name: selector[1]!, kind: "property", line: lineNumber });
      }
    }
  }

  return symbols;
}

export function findEnclosingSymbol(
  symbols: ReadonlyArray<CodeDocumentSymbol>,
  lineNumber: number,
): CodeDocumentSymbol | null {
  let match: CodeDocumentSymbol | null = null;
  for (const symbol of symbols) {
    if (symbol.line <= lineNumber) {
      match = symbol;
    } else {
      break;
    }
  }
  return match;
}

function resolveRelativeImportCandidates(
  currentFilePath: string,
  typedImport: string,
  workspaceFiles: ReadonlyArray<string>,
): ReadonlyArray<Completion> {
  if (!typedImport.startsWith(".")) return [];
  const lastSlash = currentFilePath.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? currentFilePath.slice(0, lastSlash) : "";

  // Resolve baseDir + typedImport prefix up to its last slash
  const importSlash = typedImport.lastIndexOf("/");
  const dirPart = importSlash >= 0 ? typedImport.slice(0, importSlash) : ".";
  const filePart = importSlash >= 0 ? typedImport.slice(importSlash + 1) : typedImport;

  const segments = baseDir ? baseDir.split("/") : [];
  for (const seg of dirPart.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      segments.pop();
    } else {
      segments.push(seg);
    }
  }
  const targetPrefix = segments.length > 0 ? `${segments.join("/")}/` : "";
  const seen = new Set<string>();
  const completions: Completion[] = [];

  for (const file of workspaceFiles) {
    if (!file.startsWith(targetPrefix)) continue;
    const remainder = file.slice(targetPrefix.length);
    const nextSlash = remainder.indexOf("/");
    const entry = nextSlash >= 0 ? `${remainder.slice(0, nextSlash)}/` : remainder;
    const stripped = nextSlash >= 0 ? entry : entry.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, "");
    if (!stripped.toLowerCase().startsWith(filePart.toLowerCase())) continue;
    const candidate = `${dirPart}/${stripped}`;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    completions.push({
      label: candidate,
      type: nextSlash >= 0 ? "namespace" : "text",
      detail: nextSlash >= 0 ? "folder" : entry,
      boost: 5,
    });
    if (completions.length >= 40) break;
  }
  return completions;
}

/**
 * Tier-1 zero-install completion source: provides relative workspace import path
 * completion, language keywords, extracted document symbols, and buffer identifiers.
 */
export function createLocalCompletionSource(options: {
  readonly languageId: CodeLanguageId;
  readonly relativePath: string;
  readonly getWorkspaceFiles: () => ReadonlyArray<string>;
}) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const beforeCursor = line.text.slice(0, context.pos - line.from);

    // 1. Relative import path completion (`import ... from "./..."` or `require("./...")`)
    const importMatch = /(?:from|import|require\()\s*["'](\.[^"']*)$/.exec(beforeCursor);
    if (importMatch) {
      const typed = importMatch[1] ?? "";
      const from = context.pos - typed.length;
      const importOptions = resolveRelativeImportCandidates(
        options.relativePath,
        typed,
        options.getWorkspaceFiles(),
      );
      if (importOptions.length > 0) {
        return { from, options: importOptions, validFor: /^\.[^"']*$/ };
      }
    }

    const word = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$]*/);
    if (!word && !context.explicit) return null;
    if (word && word.from === word.to && !context.explicit) return null;

    const docText = context.state.doc.toString();
    const prefix = word?.text ?? "";
    const from = word?.from ?? context.pos;
    const completionMap = new Map<string, Completion>();

    for (const sym of extractDocumentSymbols(docText, options.languageId)) {
      if (sym.name === prefix) continue;
      completionMap.set(sym.name, {
        label: sym.name,
        type:
          sym.kind === "function" || sym.kind === "method"
            ? "function"
            : sym.kind === "class"
              ? "class"
              : sym.kind === "interface" || sym.kind === "type" || sym.kind === "enum"
                ? "type"
                : "variable",
        detail: sym.detail ?? sym.kind,
        boost: 4,
      });
    }

    const keywords = LANGUAGE_KEYWORDS[options.languageId] ?? [];
    for (const keyword of keywords) {
      if (!completionMap.has(keyword)) {
        completionMap.set(keyword, {
          label: keyword,
          type: "keyword",
          boost: 1,
        });
      }
    }

    // Collect identifiers from the current buffer (capped for large files)
    const scanText = docText.length > 200_000 ? docText.slice(0, 200_000) : docText;
    const tokenRegex = /\b[A-Za-z_$][A-Za-z0-9_$]{2,48}\b/g;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = tokenRegex.exec(scanText)) !== null && count < 800) {
      const token = match[0];
      if (token === prefix || completionMap.has(token)) continue;
      completionMap.set(token, { label: token, type: "variable", boost: 0 });
      count += 1;
    }

    return {
      from,
      options: Array.from(completionMap.values()),
      validFor: /^[A-Za-z0-9_$]*$/,
    };
  };
}
