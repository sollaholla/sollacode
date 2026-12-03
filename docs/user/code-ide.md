# Code IDE Surface

The **Code** (`</>`) right-panel surface provides a full-featured, lightweight IDE inside Solla Code while keeping initial app install and startup size small through lazy loading and host-side tooling.

## Opening the Code IDE

- Click **Code** in the right panel's **Open a surface** launcher, the right-panel `+` menu, or the split-pane menu.
- Run **Open Code IDE** from the Command Palette (`⌘K`).
- Click the **Open in Code IDE** (`</>`) button from any open **Files** preview header.
- Each chat thread saves its own inline right-panel drawer width independently, so widening the Code IDE in one thread does not resize other threads.

## Per-Thread External Folder Selection

When an agent or chat thread works in a folder outside the project workspace, you can point **Code** at that external folder for that thread alone without changing the project root:

- Click the **Switch Folder** (`FolderOpen`) icon in the Explorer header, the folder button in the bottom status bar, **Open Folder…** in the empty state, or **Switch** in the mobile Files drawer / More menu.
- Choose a folder with the native desktop picker (on the primary local environment), browse remote or local directories directly inside the dialog, paste any path, or pick from recent external folders on that environment.
- Your external folder selection persists per thread. While active, the Explorer and status bar show an **External** indicator and references/mentions sent to chat automatically include the full external file path so the agent resolves the right file.
- Click **Reset** (`RotateCcw`) in the External folder banner or dialog at any time to return the thread's Code view to the project folder.

## Core IDE Capabilities

### VS Code-Style Explorer, Multi-Tab Editor & Navigation

- **Activity Rail & Resizable Sidebar** (`⌘B`): switch between **Explorer** (Open Editors, Modified files, and full workspace tree with create/rename/delete + drag-to-chat mentions), **Search in Files** (workspace-wide text/regex/case/whole-word search), **Git & Revision History**, **Outline**, and **Run & Debug**.
- **Multi-file editor tabs**: open multiple files inside one Code surface, with dirty indicators, middle-click close, breadcrumb navigation with enclosing symbol, and optimistic `expectedMtimeMs` conflict-safe saving (`⌘S`).
- **Quick Navigation**: Quick Open File (`⌘P`), Go to Symbol (`⇧⌘O`), Go to Line (`Ctrl+G`), Find & Replace (`⌘F`), multi-cursor (`⌘D`), code folding, and bracket matching.

### Highlight & Reference Code in Chat

- Highlight any line or block of code in the editor to reveal the floating selection toolbar (or press `⇧⌘L`):
  - **Reference in Chat**: attaches a structured code snippet reference directly to the active chat composer draft and focuses the composer.
  - **Note**: attach a specific question or change request alongside the highlighted code.
  - **`@` Mention**: inserts an inline `@path/to/file:L10-L25` mention into the composer.
  - **Copy**: copies `path/to/file:10-25` to the clipboard.

### Lightweight Multi-Language & Host LSP Intelligence

- Syntax grammars for 30+ languages (TypeScript, JavaScript, Python, Rust, Go, C/C++, Java, C#, Kotlin, Scala, Swift, Objective-C, HTML, CSS/SCSS, JSON, Markdown, SQL, YAML, XML, PHP, Shell, Dockerfile, Ruby, TOML, PowerShell) are code-split and dynamically imported only when a matching file opens.
- **Zero-install TypeScript/JavaScript intelligence** uses the workspace's existing TypeScript installation for live diagnostics, completions, type hover tooltips, and cross-file Go to Definition (`⌘+Click` / `F12`).
- **Host LSP Bridge** automatically connects to language servers already installed on the workspace host (`rust-analyzer`, `clangd`, `sourcekit-lsp`, `basedpyright-langserver`/`pyright-langserver`/`pylsp`, `gopls`, `typescript-language-server`) with instant local symbol and relative import-path fallback when no server is installed.
- Diagnostics appear inline and in the collapsible **Problems** drawer (`⌘J`) with a one-click **Fix** button that sends the diagnostic directly to chat.

### Git Author Blame & File Revision History

- View live working-tree diff bars (added/modified/deleted) in the editor gutter.
- Toggle **Git Blame** between **Inline** (active-line author, relative date, and commit summary), **Gutter**, or **Off**. Author emails are omitted from UI payloads to keep personal addresses off screen.
- Open the **Git & Revision History** sidebar to browse file or repository commit history, inspect commit patches or diffs against the working tree, view or restore a file at any revision, or reference a commit directly in chat.

### Integrated Debugging

- Click the editor's breakpoint gutter to add or remove breakpoints; right-click to set a conditional breakpoint expression.
- Launch or attach from **Run & Debug**:
  - **Node.js / TypeScript** via built-in V8 Inspector (CDP) — launch workspace scripts, `.vscode/launch.json` targets, or attach to a running inspector port.
  - **Python** via a zero-dependency stdlib `bdb` debugger bridge.
- Control execution (**Continue**, **Pause** for Node.js, **Step Over**, **Step Into**, **Step Out**, **Stop**; Python pauses automatically at breakpoints), inspect **Call Stack** frames and **Variables**, evaluate expressions in the **Debug Console** REPL, or click **Send stack & variables to Chat** to hand the live debug state directly to your coding agent.

## Mobile Portrait Mode

On phones and narrow portrait viewports (or when a drawer narrows below 540 px), the **Code** surface automatically switches to a portrait-optimized remote coding layout:

- **Full-width editor with touch-friendly typography**: removes the fixed left Activity Rail, inline sidebar, fold gutter, and breakpoint gutter so the full screen width goes to your code, with word wrap enabled by default and inline blame off until requested.
- **Single compact header & slide-over workspace sheet**: tap the folder button or active filename pill to switch between **Files** (Open Tabs, Modified files, and file tree), **Search**, **Outline**, **Git**, **Problems**, and **Debug** in a full-screen overlay that auto-closes when you jump to a file or line.
- **Keyboard-aware coding accessory bar**: docks **Undo**, **Redo**, **Indent/Outdent**, common code symbols (`{ } ( ) [ ] => ; : " ' \` / \_ =`), **Find**, and **Dismiss Keyboard** right above the virtual keyboard via `visualViewport` without dismissing focus.
- **Docked selection toolbar & return to chat**: highlighting code shows a docked bottom bar (**Quote in Chat**, **Note**, **`@` Mention**, **Copy**) that avoids overlapping native touch selection handles and returns straight to the chat composer.
- **Native mobile editing**: in the iOS/Android app, opening a text file from **Files** includes an **Edit** toggle with monospace editing, quick symbol keys, undo/redo, conflict-safe saving (`expectedMtimeMs`), and **Mention in chat**.
