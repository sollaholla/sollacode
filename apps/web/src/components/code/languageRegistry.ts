import type { Extension } from "@codemirror/state";

export type CodeLanguageId =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "python"
  | "rust"
  | "go"
  | "cpp"
  | "c"
  | "java"
  | "csharp"
  | "kotlin"
  | "scala"
  | "swift"
  | "objc"
  | "html"
  | "css"
  | "scss"
  | "json"
  | "markdown"
  | "sql"
  | "yaml"
  | "xml"
  | "php"
  | "shell"
  | "dockerfile"
  | "ruby"
  | "toml"
  | "powershell"
  | "plaintext";

export interface CodeLanguageSpec {
  readonly id: CodeLanguageId;
  readonly label: string;
  readonly lspLanguageId: string;
  readonly extensions: ReadonlyArray<string>;
  readonly filenames?: ReadonlyArray<string>;
}

export const CODE_LANGUAGES: ReadonlyArray<CodeLanguageSpec> = [
  {
    id: "typescript",
    label: "TypeScript",
    lspLanguageId: "typescript",
    extensions: ["ts", "mts", "cts"],
  },
  { id: "tsx", label: "TypeScript JSX", lspLanguageId: "typescriptreact", extensions: ["tsx"] },
  {
    id: "javascript",
    label: "JavaScript",
    lspLanguageId: "javascript",
    extensions: ["js", "mjs", "cjs"],
  },
  { id: "jsx", label: "JavaScript JSX", lspLanguageId: "javascriptreact", extensions: ["jsx"] },
  { id: "python", label: "Python", lspLanguageId: "python", extensions: ["py", "pyi", "pyw"] },
  { id: "rust", label: "Rust", lspLanguageId: "rust", extensions: ["rs"] },
  { id: "go", label: "Go", lspLanguageId: "go", extensions: ["go"] },
  {
    id: "cpp",
    label: "C++",
    lspLanguageId: "cpp",
    extensions: ["cpp", "cc", "cxx", "hpp", "hh", "hxx"],
  },
  { id: "c", label: "C", lspLanguageId: "c", extensions: ["c", "h"] },
  { id: "java", label: "Java", lspLanguageId: "java", extensions: ["java"] },
  { id: "csharp", label: "C#", lspLanguageId: "csharp", extensions: ["cs"] },
  { id: "kotlin", label: "Kotlin", lspLanguageId: "kotlin", extensions: ["kt", "kts"] },
  { id: "scala", label: "Scala", lspLanguageId: "scala", extensions: ["scala", "sc"] },
  { id: "swift", label: "Swift", lspLanguageId: "swift", extensions: ["swift"] },
  { id: "objc", label: "Objective-C", lspLanguageId: "objective-c", extensions: ["m", "mm"] },
  {
    id: "html",
    label: "HTML",
    lspLanguageId: "html",
    extensions: ["html", "htm", "vue", "svelte", "astro"],
  },
  { id: "css", label: "CSS", lspLanguageId: "css", extensions: ["css"] },
  { id: "scss", label: "SCSS", lspLanguageId: "scss", extensions: ["scss", "sass", "less"] },
  {
    id: "json",
    label: "JSON",
    lspLanguageId: "json",
    extensions: ["json", "jsonc", "json5", "webmanifest"],
  },
  {
    id: "markdown",
    label: "Markdown",
    lspLanguageId: "markdown",
    extensions: ["md", "mdx", "markdown"],
  },
  { id: "sql", label: "SQL", lspLanguageId: "sql", extensions: ["sql", "sqlite"] },
  { id: "yaml", label: "YAML", lspLanguageId: "yaml", extensions: ["yml", "yaml"] },
  {
    id: "xml",
    label: "XML",
    lspLanguageId: "xml",
    extensions: ["xml", "svg", "plist", "csproj", "xaml"],
  },
  { id: "php", label: "PHP", lspLanguageId: "php", extensions: ["php", "phtml"] },
  {
    id: "shell",
    label: "Shell",
    lspLanguageId: "shellscript",
    extensions: ["sh", "bash", "zsh", "fish", "env"],
    filenames: [".bashrc", ".zshrc", ".profile", ".env", ".env.local", ".env.example"],
  },
  {
    id: "dockerfile",
    label: "Dockerfile",
    lspLanguageId: "dockerfile",
    extensions: ["dockerfile"],
    filenames: ["dockerfile", "containerfile"],
  },
  {
    id: "ruby",
    label: "Ruby",
    lspLanguageId: "ruby",
    extensions: ["rb", "rake", "gemspec"],
    filenames: ["gemfile", "rakefile", "podfile", "fastfile"],
  },
  {
    id: "toml",
    label: "TOML",
    lspLanguageId: "toml",
    extensions: ["toml"],
    filenames: ["cargo.toml", "pyproject.toml"],
  },
  {
    id: "powershell",
    label: "PowerShell",
    lspLanguageId: "powershell",
    extensions: ["ps1", "psm1", "psd1"],
  },
  {
    id: "plaintext",
    label: "Plain Text",
    lspLanguageId: "plaintext",
    extensions: ["txt", "log", "gitignore"],
  },
];

const BY_ID = new Map<CodeLanguageId, CodeLanguageSpec>(
  CODE_LANGUAGES.map((spec) => [spec.id, spec]),
);
const BY_EXTENSION = new Map<string, CodeLanguageSpec>();
const BY_FILENAME = new Map<string, CodeLanguageSpec>();

for (const spec of CODE_LANGUAGES) {
  for (const ext of spec.extensions) {
    BY_EXTENSION.set(ext, spec);
  }
  for (const name of spec.filenames ?? []) {
    BY_FILENAME.set(name.toLowerCase(), spec);
  }
}

export function getCodeLanguageSpec(id: CodeLanguageId): CodeLanguageSpec {
  return BY_ID.get(id) ?? BY_ID.get("plaintext")!;
}

export function detectCodeLanguage(relativePath: string): CodeLanguageSpec {
  const normalized = relativePath.replaceAll("\\", "/");
  const fileName = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const byExactName = BY_FILENAME.get(fileName);
  if (byExactName) return byExactName;
  if (fileName.startsWith("dockerfile.") || fileName.endsWith(".dockerfile")) {
    return getCodeLanguageSpec("dockerfile");
  }
  if (fileName.startsWith(".env.")) {
    return getCodeLanguageSpec("shell");
  }
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < fileName.length - 1) {
    const ext = fileName.slice(dotIndex + 1);
    const byExt = BY_EXTENSION.get(ext);
    if (byExt) return byExt;
  }
  return getCodeLanguageSpec("plaintext");
}

const extensionCache = new Map<CodeLanguageId, Promise<Extension>>();

async function loadLegacyMode(
  loadParser: () => Promise<import("@codemirror/language").StreamParser<unknown>>,
): Promise<Extension> {
  const [{ StreamLanguage }, parser] = await Promise.all([
    import("@codemirror/language"),
    loadParser(),
  ]);
  return StreamLanguage.define(parser);
}

/**
 * Dynamically imports the CodeMirror 6 language extension on demand so unused
 * grammars stay out of the initial web bundle and load only when a matching
 * file is opened.
 */
export function loadCodeLanguageExtension(languageId: CodeLanguageId): Promise<Extension> {
  const cached = extensionCache.get(languageId);
  if (cached) return cached;

  const promise: Promise<Extension> = (async () => {
    switch (languageId) {
      case "typescript":
        return (await import("@codemirror/lang-javascript")).javascript({ typescript: true });
      case "tsx":
        return (await import("@codemirror/lang-javascript")).javascript({
          typescript: true,
          jsx: true,
        });
      case "javascript":
        return (await import("@codemirror/lang-javascript")).javascript();
      case "jsx":
        return (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
      case "python":
        return (await import("@codemirror/lang-python")).python();
      case "rust":
        return (await import("@codemirror/lang-rust")).rust();
      case "go":
        return (await import("@codemirror/lang-go")).go();
      case "cpp":
      case "c":
        return (await import("@codemirror/lang-cpp")).cpp();
      case "java":
        return (await import("@codemirror/lang-java")).java();
      case "html":
        return (await import("@codemirror/lang-html")).html();
      case "css":
      case "scss":
        return (await import("@codemirror/lang-css")).css();
      case "json":
        return (await import("@codemirror/lang-json")).json();
      case "markdown":
        return (await import("@codemirror/lang-markdown")).markdown();
      case "sql":
        return (await import("@codemirror/lang-sql")).sql();
      case "yaml":
        return (await import("@codemirror/lang-yaml")).yaml();
      case "xml":
        return (await import("@codemirror/lang-xml")).xml();
      case "php":
        return (await import("@codemirror/lang-php")).php();
      case "shell":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/shell")).shell,
        );
      case "dockerfile":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile,
        );
      case "ruby":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/ruby")).ruby,
        );
      case "swift":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/swift")).swift,
        );
      case "toml":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/toml")).toml,
        );
      case "powershell":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/powershell")).powerShell,
        );
      case "csharp":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/clike")).csharp,
        );
      case "kotlin":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/clike")).kotlin,
        );
      case "scala":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/clike")).scala,
        );
      case "objc":
        return loadLegacyMode(
          async () => (await import("@codemirror/legacy-modes/mode/clike")).objectiveC,
        );
      case "plaintext":
        return [];
    }
  })().catch((error) => {
    extensionCache.delete(languageId);
    console.warn(`Failed to load CodeMirror language pack for ${languageId}:`, error);
    return [];
  });

  extensionCache.set(languageId, promise);
  return promise;
}
