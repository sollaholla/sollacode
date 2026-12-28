import type { SettingsSectionPath } from "./SettingsSidebarNav";

/**
 * One searchable setting. `tab` is the settings route that renders it and
 * `anchor` the row id on that page (derived from the row title unless the row
 * sets an explicit id), so a result can deep-link straight to the control.
 */
export interface SettingsSearchEntry {
  readonly title: string;
  readonly tab: SettingsSectionPath;
  readonly tabLabel: string;
  readonly section: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly anchor?: string;
  /** Only meaningful when the desktop bridge exposes it. */
  readonly desktopOnly?: boolean;
  /** Only meaningful when this window's host is a Mac (Messages). */
  readonly macHostOnly?: boolean;
}

/** Row id derived from a title: "Glass opacity" → "setting-glass-opacity". */
export function settingsRowAnchor(title: string): string {
  return `setting-${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")}`;
}

/** Where the Vibe board's warning about automatic turns links to. */
export const BACKGROUND_TURNS_PER_PROVIDER_ANCHOR = settingsRowAnchor(
  "Automatic turns per provider",
);

function entries(
  tab: SettingsSectionPath,
  tabLabel: string,
  section: string,
  rows: ReadonlyArray<
    string | { title: string; keywords?: ReadonlyArray<string>; anchor?: string }
  >,
): SettingsSearchEntry[] {
  return rows.map((row) =>
    typeof row === "string"
      ? { title: row, tab, tabLabel, section }
      : {
          title: row.title,
          tab,
          tabLabel,
          section,
          ...(row.keywords ? { keywords: row.keywords } : {}),
          ...(row.anchor ? { anchor: row.anchor } : {}),
        },
  );
}

const SETTINGS_PAGE_ENTRIES: ReadonlyArray<SettingsSearchEntry> = [
  [
    "/settings/credentials",
    "Accounts",
    "Sign-ins and saved logins",
    ["credentials", "password", "pin", "sign in", "browser", "google", "oauth", "cookies"],
  ],
  [
    "/settings/devices",
    "Simulators",
    "iOS simulators and Android emulators",
    ["devices", "ios", "android", "phone", "simulator", "emulator"],
  ],
  ["/settings/keybindings", "Keybindings", "Keyboard shortcuts", ["hotkeys", "keys", "shortcut"]],
  ["/settings/storage", "Storage", "Storage and cleanup", ["disk", "database", "space"]],
  [
    "/settings/sound",
    "Sound & voice",
    "Sound and voice settings",
    ["audio", "microphone", "dictation"],
  ],
  [
    "/settings/diagnostics",
    "Diagnostics",
    "Diagnostics overview",
    ["logs", "debug", "performance"],
  ],
].map(([tab, tabLabel, title, keywords]) => ({
  tab: tab as SettingsSectionPath,
  tabLabel: tabLabel as string,
  section: tabLabel as string,
  title: title as string,
  keywords: keywords as ReadonlyArray<string>,
}));

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<SettingsSearchEntry> = [
  {
    title: "Launch at startup",
    tab: "/settings/general",
    tabLabel: "General",
    section: "Desktop",
    anchor: "setting-launch-at-startup",
    keywords: [
      "startup",
      "boot",
      "login",
      "sign in",
      "autostart",
      "auto launch",
      "reboot",
      "windows",
      "macos",
    ],
    desktopOnly: true,
  },
  ...entries("/settings/general", "General", "Threads", [
    { title: "New threads", keywords: ["worktree", "local", "default mode", "draft"] },
    { title: "Start from origin", keywords: ["worktree", "branch", "remote"] },
    {
      title: "Shared Backend",
      anchor: "setting-general-chat-mode",
      keywords: [
        "chat mode",
        "standard",
        "concurrency",
        "capacity",
        "limit",
        "queue",
        "provider",
        "account",
        "model",
        "effort",
      ],
    },
    {
      title: "Shared Mode Usage & Budgets",
      anchor: "setting-general-shared-usage",
      keywords: [
        "shared mode",
        "usage",
        "budget",
        "budgets",
        "tokens",
        "weighted",
        "overhead",
        "alerts",
        "calls",
      ],
    },
    {
      title: "Automatic turns per provider",
      keywords: [
        "background",
        "limit",
        "concurrency",
        "slot",
        "scheduled tasks",
        "queue",
        "waiting",
      ],
    },
    {
      title: "Automatic turns in total",
      keywords: ["background", "limit", "concurrency", "slot", "scheduled tasks", "global"],
    },
    { title: "Resume unfinished threads on startup", keywords: ["resume", "restart", "crash"] },
    {
      title: "Agent mode answers for you",
      keywords: ["agent mode", "auto answer", "auto approve", "questions", "approvals"],
    },
    {
      title: "Agent mode auto-ships",
      keywords: ["agent mode", "auto ship", "ship it", "deploy", "release", "confirm"],
    },
    {
      title: "Start chats in Agent mode",
      keywords: ["agent mode", "side chats", "delegated", "default mode"],
    },
    { title: "Auto-open task panel", keywords: ["plan", "tasks", "right panel"] },
    {
      title: "Suggest follow-ups",
      keywords: ["suggestions", "autocomplete", "ghost text", "tab", "next message", "reply"],
    },
    { title: "Archive confirmation", keywords: ["confirm", "archive"] },
    { title: "Delete confirmation", keywords: ["confirm", "delete", "history"] },
  ]),
  ...entries("/settings/general", "General", "Projects", [
    { title: "Project Grouping", keywords: ["sidebar", "repositories", "environments", "combine"] },
    { title: "Add project starts in", keywords: ["folder", "browser", "directory", "home"] },
  ]),
  ...entries("/settings/providers", "Providers", "Global standing rules", [
    {
      title: "Global standing rules",
      keywords: [
        "standing rules",
        "global rules",
        "instructions",
        "system prompt",
        "claude.md",
        "agents.md",
        "gemini.md",
        "antigravity",
        "codex",
        "claude",
        "parity",
        "import",
      ],
    },
  ]),
  ...entries("/settings/providers", "Providers", "Models", [
    { title: "Utility AI model", keywords: ["titles", "task drafting", "plan", "text generation"] },
    {
      title: "Solla skills",
      keywords: ["claude", "skills", "verify", "review", "plan", "tests", "lint"],
    },
    { title: "Token Optimizer", keywords: ["claude", "context", "images", "roi", "tokens"] },
    {
      title: "Idle Claude chats",
      keywords: ["compact", "compaction", "cache", "tokens", "context", "history", "expire"],
    },
  ]),
  ...entries("/settings/storage", "Storage", "Background work", [
    {
      title: "Background activity",
      anchor: "setting-background-activity",
      keywords: ["git refresh", "health probes", "policy", "intervals", "advanced"],
    },
    {
      title: "Backup worktrees folder",
      keywords: ["vibe", "external drive", "ssd", "overflow", "low disk", "free space", "gb"],
    },
    {
      title: "Attachment retention",
      keywords: ["images", "snapshots", "voice notes", "cleanup", "hours", "storage"],
    },
  ]),
  ...entries("/settings/storage", "Storage", "Storage", [
    {
      title: "Database",
      anchor: "setting-database-compaction",
      keywords: ["compact", "compaction", "vacuum", "sqlite", "disk space", "free space", "shrink"],
    },
  ]),
  ...entries("/settings/sound", "Sound & voice", "Voice input", [
    {
      title: "Voice notes",
      keywords: ["recording", "push to talk", "microphone", "audio attachment"],
    },
    {
      title: "Contextual transcription correction",
      keywords: ["dictation", "names", "punctuation", "speech"],
    },
    { title: "Voice correction model", keywords: ["dictation", "fast model", "speech"] },
  ]),
  ...entries("/settings/general", "General", "About", [
    { title: "Version", anchor: "setting-version", keywords: ["update track", "release", "about"] },
    {
      title: "App updates",
      anchor: "setting-app-updates",
      keywords: ["update", "upgrade", "download", "install", "release", "github"],
    },
    { title: "Update track", keywords: ["nightly", "stable", "release channel"] },
    { title: "Welcome tour", keywords: ["tutorial", "help", "how to use", "getting started"] },
    { title: "Diagnostics", keywords: ["tracing", "otlp", "logs", "performance", "spans"] },
  ]),
  ...entries("/settings/appearance", "Appearance", "Appearance", [
    {
      title: "Theme",
      keywords: [
        "dark",
        "light",
        "system",
        "colors",
        "color theme",
        "high contrast",
        "dracula",
        "nord",
        "monokai",
        "one dark",
        "solarized",
        "github",
        "tokyo night",
        "catppuccin",
      ],
    },
    { title: "Glass opacity", keywords: ["transparency", "blur", "menus", "dialogs"] },
    { title: "Environment identification", keywords: ["dev", "nightly", "artwork", "pill"] },
  ]),
  ...entries("/settings/appearance", "Appearance", "Content", [
    { title: "Word wrap", keywords: ["code blocks", "diffs", "long lines", "tables"] },
    { title: "Time format", keywords: ["12-hour", "24-hour", "clock", "timestamps"] },
    { title: "Assistant output", keywords: ["streaming", "tokens", "live response"] },
    { title: "Hide whitespace changes", keywords: ["diff", "whitespace", "ignore"] },
  ]),
  ...entries("/settings/sound", "Sound & voice", "Sound", [
    {
      title: "Task completion sound",
      keywords: ["audio", "chime", "ding", "bell", "finished", "done", "notification", "sound"],
    },
    {
      title: "Completion sound volume",
      keywords: ["audio", "chime", "loudness", "volume", "sound"],
    },
    { title: "Sound cues", keywords: ["audio", "tones", "voice", "microphone", "beep"] },
    {
      title: "Play completion sound",
      keywords: ["background chat", "active chat", "when", "chime"],
    },
    { title: "Cue volume", keywords: ["audio", "loudness", "sound"] },
    {
      title: "Phone-line calls",
      keywords: ["agent call", "phone", "voice filter", "typing", "keyboard", "realism"],
    },
    {
      title: "Mute system audio while listening",
      keywords: ["audio", "microphone", "push to talk", "macos"],
    },
  ]),
  ...entries("/settings/appearance", "Appearance", "Thread list", [
    { title: "Flat thread list", keywords: ["sidebar", "projects", "grouping"] },
    {
      title: "Thread view",
      keywords: ["sidebar", "simple", "grouped", "working", "finished", "idle", "inbox"],
    },
    { title: "Auto-settle inactive threads", keywords: ["sidebar", "settle", "inactive", "tidy"] },
  ]),
  ...entries("/settings/keybindings", "Keybindings", "Keybindings", [
    {
      title: "Keybindings",
      anchor: "setting-keybindings",
      keywords: ["shortcuts", "hotkeys", "keyboard", "command", "terminal", "composer"],
    },
  ]),
  ...entries("/settings/providers", "Providers", "Providers", [
    {
      title: "Providers",
      anchor: "setting-providers",
      keywords: [
        "claude",
        "codex",
        "grok",
        "cursor",
        "opencode",
        "api key",
        "login",
        "cli",
        "models",
      ],
    },
    {
      title: "Chat assignments",
      anchor: "setting-provider-chat-assignments",
      keywords: ["bulk", "provider", "account", "model", "effort"],
    },
    { title: "Health check interval", keywords: ["refresh", "availability", "versions", "probe"] },
  ]),
  ...entries("/settings/providers", "Providers", "Provider preferences", [
    { title: "Provider usage bar", keywords: ["quota", "usage", "limits", "composer"] },
    { title: "Provider update checks", keywords: ["cli", "versions", "upgrade"] },
  ]),
  ...entries("/settings/orchestrator", "Orchestrator", "Orchestrator", [
    { title: "Enable the orchestrator", keywords: ["voice", "assistant", "orb"] },
    { title: "Voice provider", keywords: ["openai", "grok", "realtime"] },
    { title: "OpenAI API key", keywords: ["voice", "credentials", "secret"] },
    { title: "Grok Voice API key", keywords: ["xai", "voice", "credentials", "secret"] },
    { title: "Voice", keywords: ["speaker", "tts", "tone"] },
    { title: "Language", keywords: ["locale", "speech", "transcription"] },
    { title: "Floating bubble", keywords: ["orb", "overlay", "window", "always on top"] },
    { title: "Model", anchor: "setting-model", keywords: ["realtime model", "voice model"] },
  ]),
  ...entries("/settings/orchestrator", "Orchestrator", "Interruptions", [
    { title: "Let me interrupt by talking over it", keywords: ["barge in", "interrupt"] },
  ]),
  ...entries("/settings/orchestrator", "Orchestrator", "Microphone", [
    { title: "Filter background noise", keywords: ["noise suppression", "microphone"] },
  ]),
  ...entries("/settings/orchestrator", "Orchestrator", "Usage", [
    { title: "Stop listening after silence", keywords: ["timeout", "idle", "microphone"] },
    { title: "Silence before stopping", keywords: ["timeout", "seconds"] },
    { title: "Come back when awaited work finishes", keywords: ["notify", "resume", "await"] },
  ]),
  ...entries("/settings/orchestrator", "Orchestrator", "Activation", [
    { title: "How to start talking", keywords: ["push to talk", "wake word", "hotkey"] },
    { title: "Wake word", keywords: ["hey", "activation phrase"] },
  ]),
  ...entries("/settings/orchestrator", "Orchestrator", "Authority", [
    { title: "What the orchestrator may do", keywords: ["permissions", "actions", "autonomy"] },
    { title: "Confirm destructive actions", keywords: ["safety", "confirm", "delete"] },
  ]),
  ...entries("/settings/agents", "Agents", "Agent Stack", [
    { title: "Enable Agent Stack", keywords: ["custom agents", "sidebar", "agents"] },
    { title: "Desktop agent alerts", keywords: ["notifications", "agents", "blockers"] },
  ]),
  ...entries("/settings/messages", "Messages (Mac)", "Messages", [
    {
      title: "Set up Messages",
      anchor: "messages-setup",
      keywords: ["imessage", "sms", "texts", "full disk access", "automation", "agents"],
    },
    {
      title: "Agents and people",
      anchor: "messages-agents",
      keywords: ["imessage", "contacts", "note to self", "listen only", "reply", "send test"],
    },
    {
      title: "Connected agents",
      anchor: "messages-connected-agents",
      keywords: ["remote", "computers", "imessage"],
    },
    { title: "Texting rules", anchor: "messages-rules", keywords: ["imessage", "rules", "agents"] },
  ]).map((entry) => ({ ...entry, macHostOnly: true })),
  ...entries("/settings/messages", "Messages (Mac)", "Contacts", [
    { title: "Contacts", anchor: "messages-contacts", keywords: ["address book", "people"] },
    { title: "Agent contact updates", keywords: ["add", "edit", "approval"] },
    { title: "Contacts permission", keywords: ["macos", "privacy", "access"] },
  ]).map((entry) => ({ ...entry, macHostOnly: true })),
  ...entries("/settings/messages", "Messages (Mac)", "Privacy", [
    { title: "Messages connection", keywords: ["imessage", "turn off", "disconnect", "texts"] },
  ]).map((entry) => ({ ...entry, macHostOnly: true })),
  ...entries("/settings/source-control", "Source Control", "Version Control", [
    {
      title: "Version Control",
      anchor: "setting-version-control",
      keywords: ["git", "github", "repositories", "scan", "remotes", "credentials"],
    },
    { title: "Server environment", keywords: ["git", "ssh", "credentials", "environment"] },
  ]),
  ...entries("/settings/source-control", "Source Control", "Text generation", [
    {
      title: "Source control writing style",
      keywords: ["commit messages", "pull requests", "tone"],
    },
    { title: "Follow change request templates", keywords: ["pull request template", "github"] },
    { title: "Source control writer model", keywords: ["commit messages", "model", "ai"] },
  ]),
  ...entries("/settings/connections", "Connections", "Connections", [
    {
      title: "Connect another device",
      keywords: ["pairing", "qr", "phone", "mobile", "tailscale", "remote"],
    },
    {
      title: "Advanced connection settings",
      keywords: ["port", "https", "tailscale", "network", "listen"],
    },
    { title: "Administrative access", keywords: ["admin", "sessions", "devices", "revoke"] },
    { title: "Remote environments", keywords: ["ssh", "wsl", "windows", "servers", "hosts"] },
    {
      title: "Share with connected devices and agents",
      keywords: ["relay", "share", "other computers", "phone", "tailscale", "remote environments"],
    },
    {
      title: "Remote elevation & verification",
      anchor: "setting-host-approvals",
      keywords: [
        "uac",
        "windows",
        "elevation",
        "administrator",
        "sudo",
        "xcode",
        "keychain",
        "codesign",
        "pin",
        "password",
        "remote control",
      ],
    },
    {
      title: "Remote elevation & verification approvals",
      keywords: [
        "uac",
        "windows",
        "elevation",
        "administrator",
        "sudo",
        "xcode",
        "keychain",
        "codesign",
        "pin",
        "password",
        "remote control",
      ],
    },
    {
      title: "Windows UAC elevation service",
      keywords: ["uac", "windows", "service", "localsystem", "winlogon", "elevation", "pin"],
    },
    {
      title: "Ask before using Solla passkeys",
      keywords: ["passkey", "passkeys", "webauthn", "verification", "confirm", "touch id"],
    },
    { title: "WSL backend", keywords: ["windows", "linux", "distro"] },
  ]),
  ...entries("/settings/projects", "Projects", "Projects", [
    {
      title: "Projects",
      anchor: "setting-projects",
      keywords: ["manage projects", "statistics", "stats", "overview"],
    },
    {
      title: "Rename or remove a project",
      anchor: "setting-project-list",
      keywords: ["delete project", "project name", "title"],
    },
    {
      title: "Project storage",
      anchor: "setting-project-storage",
      keywords: [
        "disk space",
        "size",
        "folder size",
        "browse files",
        "cache cleanup",
        "dry run",
        "attachments",
        "artifacts",
        "history",
        "bytes",
      ],
    },
    {
      title: "Project token usage",
      anchor: "setting-project-tokens",
      keywords: ["spend", "cost", "dollars", "billing", "usage"],
    },
    {
      title: "Usage analytics",
      anchor: "setting-usage-analytics",
      keywords: ["tokens", "analytics", "mac storage bar", "breakdown", "categories", "projects"],
    },
    {
      title: "Usage by project",
      anchor: "setting-usage-by-project",
      keywords: ["tokens", "project share", "storage bar", "stacked bar"],
    },
    {
      title: "Usage by provider",
      anchor: "setting-usage-by-provider",
      keywords: [
        "tokens",
        "provider",
        "claude",
        "codex",
        "antigravity",
        "cursor",
        "grok",
        "opencode",
        "breakdown",
        "cache",
      ],
    },
    {
      title: "Usage by category",
      anchor: "setting-usage-by-category",
      keywords: ["side chats", "agents", "orchestrator", "automated", "aspect", "category"],
    },
    {
      title: "Cache usage",
      anchor: "setting-cache-usage",
      keywords: ["cache", "cached tokens", "cache hit rate", "cache writes", "estimated"],
    },
    {
      title: "ADE prompt injections",
      anchor: "setting-ade-injections",
      keywords: ["ade", "injection", "hints", "policies", "mcp", "host tools", "system prompt"],
    },
  ]),
  ...entries("/settings/archived", "Archive", "Archived threads", [
    {
      title: "Archived threads",
      anchor: "setting-archived-threads",
      keywords: ["restore", "unarchive", "history", "old threads"],
    },
  ]),
  {
    title: "Permissions",
    tab: "/settings/permissions",
    tabLabel: "Permissions",
    section: "Permissions",
    anchor: "setting-permissions",
    keywords: ["microphone", "screen recording", "accessibility", "macos", "privacy"],
    desktopOnly: true,
  },
  {
    title: "Simulators and emulators",
    tab: "/settings/devices",
    tabLabel: "Simulators",
    section: "Simulators",
    anchor: "setting-devices",
    keywords: [
      "devices",
      "ios simulator",
      "iphone",
      "ipad",
      "android emulator",
      "pixel",
      "avd",
      "xcode",
      "android studio",
      "mobile",
      "phone",
      "tablet",
    ],
  },
  {
    title: "Accounts",
    tab: "/settings/credentials",
    tabLabel: "Accounts",
    section: "Accounts",
    anchor: "setting-signed-in-accounts",
    keywords: [
      "google",
      "oauth",
      "github",
      "microsoft",
      "sign in",
      "sign out",
      "logged out",
      "session",
      "browser profile",
      "cookies",
    ],
  },
  {
    title: "Browser data",
    tab: "/settings/credentials",
    tabLabel: "Accounts",
    section: "Accounts",
    anchor: "setting-browser-data",
    keywords: ["cookies", "encrypted", "cache", "profiles", "cleanup", "project browser"],
  },
  {
    title: "Passkeys",
    tab: "/settings/credentials",
    tabLabel: "Accounts",
    section: "Passkeys",
    anchor: "setting-passkeys",
    keywords: ["passkey", "webauthn", "security key", "sign in"],
  },
  {
    title: "Saved passwords and PINs",
    tab: "/settings/credentials",
    tabLabel: "Accounts",
    section: "Saved logins",
    anchor: "setting-saved-passwords",
    keywords: [
      "credentials",
      "login",
      "sign in",
      "username",
      "email",
      "password",
      "pin",
      "code",
      "autofill",
      "browser",
      "preview",
    ],
  },
  ...entries("/settings/orchestrator", "Orchestrator", "Agent calls", [
    { title: "Microphone", keywords: ["input device", "voice", "audio"] },
    { title: "Agent calls", keywords: ["phone", "voice", "ring", "call"] },
    { title: "Agents can call me", keywords: ["phone", "ring", "call", "notify"] },
    { title: "Assistant agent", keywords: ["voice", "delegate", "agent"] },
    { title: "GPT-Live delegation", keywords: ["voice", "openai", "realtime", "delegate"] },
    { title: "Recent tool calls", keywords: ["history", "voice", "activity"] },
    { title: "What it speaks up about", keywords: ["announce", "voice", "notifications"] },
  ]),
  ...entries("/settings/agents", "Agents", "Agent names", [
    { title: "Agent names", keywords: ["rename", "mention", "handle"] },
  ]),
  ...entries("/settings/storage", "Storage", "Cleanup", [
    { title: "Automatic storage cleanup", keywords: ["disk", "space", "delete", "old builds"] },
    { title: "Auto-delete archived chats", keywords: ["retention", "48 hours", "archive"] },
    { title: "Last compaction", keywords: ["database", "compact", "vacuum"] },
    { title: "Chat history", keywords: ["delete old chats", "days", "estimate", "retention"] },
  ]),
  ...entries("/settings/archived", "Archive", "Archived threads", [
    { title: "Archive cleanup", keywords: ["delete", "old chats", "bulk"] },
    { title: "Delete all archived chats", keywords: ["remove", "bulk", "clear"] },
    { title: "Push notifications on this device", keywords: ["alerts", "web push", "phone"] },
  ]),
  ...entries("/settings/connections", "Connections", "Connections", [
    { title: "This environment", keywords: ["computer", "server", "host", "label"] },
    { title: "Network access", keywords: ["lan", "bind", "listen", "port"] },
    { title: "Tailscale HTTPS", keywords: ["tailnet", "certificate", "remote"] },
    { title: "Authorized clients", keywords: ["devices", "sessions", "revoke", "paired"] },
    { title: "Remote control", keywords: ["screen", "mouse", "keyboard", "desktop"] },
    { title: "Scan and connect", keywords: ["qr", "pair", "phone", "camera"] },
    { title: "Nearby Solla Code", keywords: ["discover", "lan", "bonjour", "other computers"] },
    { title: "Version drift", keywords: ["update", "mismatch", "out of date"] },
    { title: "WSL only", keywords: ["windows", "linux", "subsystem"] },
  ]),
  ...entries("/settings/projects", "Projects", "Project details", [
    { title: "Token usage", keywords: ["statistics", "cost", "tokens", "spend"] },
  ]),
  ...entries("/settings/appearance", "Appearance", "Thread list", [
    { title: "Days of inactivity before auto-settle", keywords: ["settle", "idle", "sidebar"] },
  ]),
  ...entries("/settings/source-control", "Source Control", "Version Control", [
    { title: "Source Control Providers", keywords: ["github", "gitlab", "bitbucket", "azure"] },
  ]),
  ...entries("/settings/providers", "Providers", "Models", []),
  ...entries("/settings/diagnostics", "Diagnostics", "Resources", [
    { title: "Resource monitor", keywords: ["cpu", "memory", "performance"] },
    { title: "Resource History", keywords: ["cpu", "memory", "chart"] },
    { title: "Resource timeline", keywords: ["cpu", "memory", "chart"] },
    { title: "Host & collection", keywords: ["machine", "sampling"] },
    { title: "Instrumented application I/O", keywords: ["disk", "read", "write", "network"] },
    { title: "Live Processes", keywords: ["running", "pid", "kill"] },
    { title: "Live process tree", keywords: ["running", "children", "pid"] },
  ]),
  ...entries("/settings/diagnostics", "Diagnostics", "Traces", [
    { title: "Trace Diagnostics", keywords: ["logs", "observability", "debug"] },
    { title: "Latest Failures", keywords: ["errors", "logs", "debug"] },
    { title: "Most Common Failures", keywords: ["errors", "logs", "debug"] },
    { title: "Slowest Spans", keywords: ["performance", "latency"] },
    { title: "Top Span Names", keywords: ["performance", "traces"] },
    { title: "Span Logs", keywords: ["logs", "debug"] },
  ]),
  // Whole pages, so a section is findable by name or by what it holds.
  ...SETTINGS_PAGE_ENTRIES,
];

export interface SettingsSearchResult extends SettingsSearchEntry {
  readonly anchorId: string;
  readonly score: number;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Rank settings for a query: title prefix > title word > title substring >
 * section/tab > keyword. Every query token must hit somewhere. Empty query
 * returns nothing so the sidebar can fall back to the plain tab list.
 */
export function searchSettings(
  query: string,
  index: ReadonlyArray<SettingsSearchEntry> = SETTINGS_SEARCH_INDEX,
  options: { readonly includeDesktopOnly?: boolean; readonly includeMacHostOnly?: boolean } = {},
): SettingsSearchResult[] {
  const tokens = normalize(query).split(" ").filter(Boolean);
  if (tokens.length === 0) return [];
  const results: SettingsSearchResult[] = [];
  for (const entry of index) {
    if (entry.desktopOnly && !options.includeDesktopOnly) continue;
    if (entry.macHostOnly && !options.includeMacHostOnly) continue;
    const title = normalize(entry.title);
    const context = normalize(`${entry.section} ${entry.tabLabel}`);
    const keywords = (entry.keywords ?? []).map(normalize);
    let score = 0;
    let matchedAll = true;
    for (const token of tokens) {
      if (title.startsWith(token)) score += 40;
      else if (title.split(" ").some((word) => word.startsWith(token))) score += 30;
      else if (title.includes(token)) score += 20;
      else if (context.includes(token)) score += 10;
      else if (keywords.some((keyword) => keyword.includes(token))) score += 8;
      else {
        matchedAll = false;
        break;
      }
    }
    if (!matchedAll) continue;
    results.push({ ...entry, anchorId: entry.anchor ?? settingsRowAnchor(entry.title), score });
  }
  // At equal scores the shorter title is the closer match: "provider" should
  // land on "Providers" before "Provider update checks".
  return results.sort(
    (left, right) =>
      right.score - left.score ||
      left.title.length - right.title.length ||
      left.title.localeCompare(right.title),
  );
}
