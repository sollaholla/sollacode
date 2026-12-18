// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";

/**
 * Names for the listening ports in the browser's "Local servers" list.
 *
 * The port scanner only knows each listener's process name, so a list full of
 * dev servers read "node, node, node, Python". These helpers read the command
 * line and working folder instead, and turn them into something a person can
 * recognise: "Vite in my-app", "http.server in share".
 *
 * Command lines can carry tokens and passwords. Anything that looks like one
 * is masked here, on the host, before the line leaves it.
 */

export interface LocalServerDetails {
  /** A service the operating system runs for itself, not something a person started. */
  readonly system: boolean;
  readonly label: string | null;
  readonly project: string | null;
  readonly command: string | null;
}

/** Processes macOS and common tools run, which their name alone doesn't explain. */
const KNOWN_PROCESSES: Readonly<Record<string, string>> = {
  ControlCenter: "AirPlay Receiver",
  rapportd: "Handoff and Continuity",
  sharingd: "AirDrop and Sharing",
  sshd: "SSH server",
  adb: "Android Debug Bridge",
  mongod: "MongoDB",
  postgres: "PostgreSQL",
  mysqld: "MySQL",
  "redis-server": "Redis",
  ollama: "Ollama",
  "com.docker.backend": "Docker",
  "Code Helper": "VS Code",
  "Cursor Helper": "Cursor",
};

/**
 * Operating-system services that listen on their own: macOS AirPlay,
 * Handoff and AirDrop, and Windows' RPC, file sharing and print services.
 */
const SYSTEM_PROCESSES = new Set([
  "ControlCenter",
  "rapportd",
  "sharingd",
  "AirPlayXPCHelper",
  "remoted",
  "launchd",
  "mDNSResponder",
  "svchost",
  "System",
  "lsass",
  "wininit",
  "services",
  "spoolsv",
  "Idle",
]);

/** Where macOS and Windows keep their own programs. A user's sshd in /usr/sbin isn't one. */
const SYSTEM_EXECUTABLE = /^(\/System\/|\/usr\/libexec\/|[a-z]:\\windows\\)/iu;

/** Packages and modules whose own name is less clear than this one. */
const KNOWN_TOOLS: Readonly<Record<string, string>> = {
  vite: "Vite",
  next: "Next.js",
  nuxt: "Nuxt",
  astro: "Astro",
  "webpack-dev-server": "webpack dev server",
  "react-scripts": "Create React App",
  storybook: "Storybook",
  wrangler: "Cloudflare Wrangler",
  expo: "Expo",
  "@expo/cli": "Expo",
  "react-native": "Metro",
  "serve-sim": "Simulator stream",
  "http.server": "Python file server",
  "http-server": "http-server",
  uvicorn: "Uvicorn",
  gunicorn: "Gunicorn",
  flask: "Flask",
  streamlit: "Streamlit",
  jupyter: "Jupyter",
  "jupyter-lab": "JupyterLab",
  "jupyter-notebook": "Jupyter",
};

const NODE_LIKE = new Set(["node", "bun", "deno", "tsx", "ts-node"]);
const PYTHON_LIKE = /^python(\d+(\.\d+)?)?$/iu;
const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "npx"]);

/** Node and Python flags that take the next word as their value. */
const FLAGS_WITH_VALUE = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--conditions",
  "-C",
  "--inspect-port",
  "--title",
  "-X",
  "-W",
  "-Q",
]);

/** Folder names that say nothing about which project a server belongs to. */
const GENERIC_FOLDERS = new Set([
  "scripts",
  "script",
  "bin",
  ".bin",
  "tools",
  "tool",
  "src",
  "dist",
  "build",
  "out",
  "lib",
  "server",
  "servers",
  "web",
  "app",
  "apps",
  "public",
  "static",
  "www",
  "site",
  "node_modules",
]);

const SCRIPT_EXTENSION = /\.(mjs|cjs|js|mts|cts|ts|jsx|tsx|py|rb|php)$/iu;
const SECRET_NAME =
  /(token|secret|passw(or)?d|passwd|api[-_]?key|access[-_]?key|auth|credential|cookie|bearer)/iu;
const MAX_COMMAND_LENGTH = 300;

/**
 * Splits a command line into words. Double and single quotes group words;
 * `ps` writes no quotes, so a path with spaces needs {@link executableEnd}.
 */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let current = "";
  let quoteChar: '"' | "'" | null = null;
  let started = false;
  for (const char of line) {
    if (quoteChar === null && (char === '"' || char === "'")) {
      quoteChar = char;
      started = true;
      continue;
    }
    if (quoteChar !== null && char === quoteChar) {
      quoteChar = null;
      started = true;
      continue;
    }
    if (quoteChar === null && /\s/u.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) words.push(current);
  return words;
}

/**
 * Where the executable ends in an unquoted `ps` line. `/Applications/Solla
 * Code.app/Contents/MacOS/Solla Code --flag` holds spaces, but its last part
 * is the process name, which `lsof` reports.
 */
function executableEnd(line: string, processName: string | null): number {
  if (line.startsWith('"')) {
    const close = line.indexOf('"', 1);
    return close < 0 ? line.length : close + 1;
  }
  if (processName && processName.includes(" ")) {
    // `/Solla Code.app/…/Solla Code --flag`: the name must end a word.
    const marker = `/${processName}`;
    if (line.endsWith(marker)) return line.length;
    const at = line.indexOf(`${marker} `);
    if (at >= 0) return at + marker.length;
  }
  const space = line.search(/\s/u);
  return space < 0 ? line.length : space;
}

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash < 0 ? trimmed : trimmed.slice(slash + 1);
}

function dirName(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return slash <= 0 ? path.slice(0, Math.max(slash, 0) + 1) : path.slice(0, slash);
}

function isAbsolute(path: string): boolean {
  return path.startsWith("/") || /^[a-z]:[\\/]/iu.test(path) || path.startsWith("~");
}

function joinPath(base: string, relative: string): string {
  return `${base.replace(/[\\/]+$/u, "")}/${relative.replace(/^\.[\\/]/u, "")}`;
}

/** The package a path inside `node_modules` belongs to, `.bin` links included. */
function packageFromNodeModules(path: string): string | null {
  const normalized = path.replace(/\\/gu, "/");
  const at = normalized.lastIndexOf("node_modules/");
  if (at < 0) return null;
  const parts = normalized.slice(at + "node_modules/".length).split("/");
  if (parts[0] === ".bin") return parts[1] ? parts[1].replace(SCRIPT_EXTENSION, "") : null;
  if (parts[0]?.startsWith("@") && parts[1]) return `${parts[0]}/${parts[1]}`;
  return parts[0] || null;
}

/** `@scope/name` reads as `name` unless the scoped name is a known tool. */
function packageLabel(name: string): string {
  return (
    KNOWN_TOOLS[name] ??
    KNOWN_TOOLS[name.replace(/^@[^/]+\//u, "")] ??
    name.replace(/^@[^/]+\//u, "")
  );
}

/** The folder above any `node_modules`, so a dependency's server names its project. */
function outsideNodeModules(path: string): string {
  const normalized = path.replace(/\\/gu, "/");
  const at = normalized.indexOf("/node_modules/");
  return at < 0 ? path : normalized.slice(0, at);
}

/** The first word after the flags, and the value of `-m` when Python runs a module. */
function firstOperand(words: ReadonlyArray<string>): {
  script: string | null;
  module: string | null;
} {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-m") return { script: null, module: words[index + 1] ?? null };
    if (word === "--") continue;
    if (word.startsWith("-")) {
      if (!word.includes("=") && FLAGS_WITH_VALUE.has(word)) index += 1;
      continue;
    }
    // `deno run app.ts`, `bun run dev`.
    if ((word === "run" || word === "x") && index === 0) continue;
    return { script: word, module: null };
  }
  return { script: null, module: null };
}

function projectFrom(path: string | null, home: string | null): string | null {
  if (!path) return null;
  let current = path.replace(/[\\/]+$/u, "");
  for (let depth = 0; depth < 6 && current.length > 0; depth += 1) {
    if (home && (current === home || current === "~")) return null;
    const name = baseName(current);
    if (name === "" || /^[a-z]:$/iu.test(name)) return null;
    if (!GENERIC_FOLDERS.has(name.toLowerCase())) {
      if (["tmp", "private", "var", "Users", "home"].includes(name)) return null;
      return name;
    }
    const parent = dirName(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

function valueAfter(words: ReadonlyArray<string>, flag: string): string | null {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === flag) return words[index + 1] ?? null;
    if (word.startsWith(`${flag}=`)) return word.slice(flag.length + 1);
  }
  return null;
}

const EMAIL_LITERAL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
const IPV4_LITERAL_RE =
  /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])/gu;
const BRACKETED_IPV6_RE = /\[([0-9A-Fa-f:]+(?:%[^\]\s]+)?)\]/gu;
const QUERY_SECRET_PARAM_RE =
  /([?&#])((?:[A-Za-z0-9._-]*?(?:token|secret|passw(?:or)?d|passwd|api[-_]?key|access[-_]?key|auth|credential|cookie|bearer)|key|sig|signature))=([^&#\s]+)/giu;
const BARE_TOKEN_RE =
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gu;
const INLINE_BEARER_RE = /(\b(?:Bearer|Basic)\s+)[^\s"']+/giu;
const AUTH_SCHEME_WORD = /^(?:bearer|basic|token)$/iu;
const AUTH_HEADER_WORD =
  /^(?:(?:proxy-)?authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token):?$/iu;
const SENSITIVE_HEADER_VALUE_RE =
  /^((?:proxy-)?authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token)\s*:\s*(.+)$/iu;
const HEADER_FLAGS = new Set(["-H", "--header"]);
const USER_AUTH_FLAGS = new Set(["--user"]);

function maskHeaderValue(value: string): string {
  const headerMatch = SENSITIVE_HEADER_VALUE_RE.exec(value.trim());
  if (headerMatch) {
    const schemeMatch = /^(Bearer|Basic)\s+\S+/iu.exec(headerMatch[2]!.trim());
    return schemeMatch ? `${headerMatch[1]}: ${schemeMatch[1]} •••` : `${headerMatch[1]}: •••`;
  }
  return redactIpAndEmailLiterals(value);
}

function redactIpAndEmailLiterals(word: string): string {
  let sanitized = word
    .replace(/(\w+:\/\/)[^\s/@]+@/gu, "$1•••@")
    .replace(QUERY_SECRET_PARAM_RE, "$1$2=•••")
    .replace(INLINE_BEARER_RE, "$1•••")
    .replace(BARE_TOKEN_RE, "•••")
    .replace(EMAIL_LITERAL_RE, "•••@•••")
    .replace(IPV4_LITERAL_RE, "•••")
    .replace(BRACKETED_IPV6_RE, (match, inner: string) => {
      const host = inner.split("%")[0] ?? "";
      return NodeNet.isIP(host) === 6 ? "[•••]" : match;
    });
  // Handle unbracketed IPv6 tokens (either standalone or as `--flag=<ipv6>`).
  const eqIndex = sanitized.indexOf("=");
  const valuePart = eqIndex >= 0 ? sanitized.slice(eqIndex + 1) : sanitized;
  const ipv6Candidate = valuePart.split("%")[0] ?? "";
  if (ipv6Candidate.includes(":") && NodeNet.isIP(ipv6Candidate) === 6) {
    sanitized = eqIndex >= 0 ? `${sanitized.slice(0, eqIndex + 1)}•••` : "•••";
  }
  return sanitized;
}

/** Masks secrets, IP addresses, and emails before command lines leave the host. */
export function maskSecrets(words: ReadonlyArray<string>): string[] {
  const masked: string[] = [];
  let maskNext = false;
  let maskNextHeader = false;
  let maskNextBasicUser = false;
  for (const word of words) {
    if (maskNextHeader && !word.startsWith("-")) {
      maskNextHeader = false;
      if (AUTH_HEADER_WORD.test(word)) {
        maskNext = true;
        masked.push(word);
        continue;
      }
      masked.push(maskHeaderValue(word));
      continue;
    }
    maskNextHeader = false;
    if (maskNextBasicUser && !word.startsWith("-")) {
      maskNextBasicUser = false;
      // Only mask `-u user:pass` basic-auth pairs; keep `python3 -u script.py`
      // and URL args like `redis-cli -u redis://...` (masked via URL redaction) intact.
      if (!word.includes("://") && word.includes(":")) {
        masked.push("•••");
        continue;
      }
    }
    maskNextBasicUser = false;
    if (maskNext && !word.startsWith("-")) {
      // Preserve auth scheme keyword (`Authorization: Bearer <secret>`) and mask the token after it.
      if (AUTH_SCHEME_WORD.test(word)) {
        masked.push(word);
        continue;
      }
      masked.push("•••");
      maskNext = false;
      continue;
    }
    maskNext = false;
    const headerFlag = /^(-H|--header)=(.*)$/u.exec(word);
    if (headerFlag) {
      masked.push(`${headerFlag[1]}=${maskHeaderValue(headerFlag[2]!)}`);
      continue;
    }
    const flag = /^(--?[\w.-]+)(=)(.*)$/u.exec(word);
    if (flag && (SECRET_NAME.test(flag[1]!) || USER_AUTH_FLAGS.has(flag[1]!) || flag[1] === "-u")) {
      masked.push(`${flag[1]}=•••`);
      continue;
    }
    const assignment = /^([A-Za-z_][\w]*)=(.+)$/u.exec(word);
    if (assignment && SECRET_NAME.test(assignment[1]!)) {
      masked.push(`${assignment[1]}=•••`);
      continue;
    }
    if (SENSITIVE_HEADER_VALUE_RE.test(word.trim())) {
      masked.push(maskHeaderValue(word));
      continue;
    }
    if (HEADER_FLAGS.has(word)) {
      maskNextHeader = true;
      masked.push(word);
      continue;
    }
    if (word === "-u") {
      maskNextBasicUser = true;
      masked.push(word);
      continue;
    }
    if (
      (/^--?[\w.-]+$/u.test(word) && (SECRET_NAME.test(word) || USER_AUTH_FLAGS.has(word))) ||
      AUTH_SCHEME_WORD.test(word) ||
      AUTH_HEADER_WORD.test(word)
    ) {
      maskNext = true;
    }
    masked.push(redactIpAndEmailLiterals(word));
  }
  return masked;
}

/**
 * Redacts secrets, credentials, URL query tokens, IP addresses, and emails
 * from a full process command line before it leaves the host or is persisted.
 */
export function redactProcessCommandLine(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0) return command;
  return maskSecrets(splitCommandLine(trimmed)).join(" ");
}

function abbreviateHome(text: string, home: string | null): string {
  if (!home || home.length < 2) return text;
  return text.split(home).join("~");
}

/**
 * A label, project and display command for one listener.
 *
 * `commandLine` is what `ps -o args=` or `Win32_Process.CommandLine` printed;
 * `cwd` is the process's working folder when the host can read it.
 */
export function describeLocalServer(input: {
  readonly processName: string | null;
  readonly commandLine: string | null;
  readonly cwd: string | null;
  readonly home: string | null;
}): LocalServerDetails {
  const processName = input.processName?.trim() || null;
  const line = input.commandLine?.trim() || null;
  const cwd = input.cwd?.trim() || null;
  const known = processName ? KNOWN_PROCESSES[processName] : undefined;
  const namedSystem = processName !== null && SYSTEM_PROCESSES.has(processName);
  if (!line) {
    return {
      system: namedSystem,
      label: known ?? null,
      project: known ? null : projectFrom(cwd, input.home),
      command: null,
    };
  }

  const end = executableEnd(line, processName);
  const executable = line.slice(0, end).replace(/^"|"$/gu, "");
  const rest = splitCommandLine(line.slice(end));
  const program = baseName(executable).replace(/\.exe$/iu, "");
  const programKey = program.toLowerCase();

  let label: string | null = known ?? null;
  // A system process's working folder is wherever it was launched from.
  let projectPath: string | null = known ? null : cwd;

  if (!known && (NODE_LIKE.has(programKey) || PYTHON_LIKE.test(program))) {
    const { script, module } = firstOperand(rest);
    if (module) {
      label = KNOWN_TOOLS[module] ?? module;
      projectPath = valueAfter(rest, "--directory") ?? valueAfter(rest, "-d") ?? cwd;
    } else if (script) {
      const resolved = isAbsolute(script) || !cwd ? script : joinPath(cwd, script);
      const fromPackage = packageFromNodeModules(resolved);
      const name = baseName(script).replace(SCRIPT_EXTENSION, "");
      label = fromPackage ? packageLabel(fromPackage) : (KNOWN_TOOLS[name] ?? name);
      // A relative script runs from its project's root; an absolute one names
      // its folder itself.
      projectPath = fromPackage
        ? outsideNodeModules(resolved)
        : isAbsolute(script)
          ? dirName(resolved)
          : (cwd ?? dirName(resolved));
    }
  } else if (!known && PACKAGE_RUNNERS.has(programKey)) {
    const words = rest.filter((word) => !word.startsWith("-")).slice(0, 2);
    label = [program, ...words].join(" ");
  } else if (!known) {
    const fromPackage = packageFromNodeModules(executable);
    if (fromPackage) {
      label = packageLabel(fromPackage);
      projectPath = outsideNodeModules(executable);
    }
  }

  const display = [program, ...maskSecrets(rest)].join(" ");
  const command = abbreviateHome(display, input.home);
  return {
    system: namedSystem || SYSTEM_EXECUTABLE.test(executable),
    label,
    project: projectFrom(projectPath, input.home),
    command:
      command.length > MAX_COMMAND_LENGTH
        ? `${command.slice(0, MAX_COMMAND_LENGTH - 1)}…`
        : command,
  };
}

/** `ps -o pid=,args=` output, one process per line. */
export function parsePsArgs(raw: string): Map<number, string> {
  const lines = new Map<number, string>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid > 0) lines.set(pid, match[2]!.trim());
  }
  return lines;
}

/** `lsof -a -d cwd -p <pids> -F pn` output. */
export function parseLsofCwd(raw: string): Map<number, string> {
  const folders = new Map<number, string>();
  let pid: number | null = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number.parseInt(line.slice(1), 10);
      pid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } else if (line.startsWith("n") && pid !== null) {
      folders.set(pid, line.slice(1));
    }
  }
  return folders;
}

const THREAD_TAG = /\bSOLLA_THREAD_ID=([\w-]{1,128})(?=\s|$)/gu;

/**
 * `ps eww -o pid=,command=` output: each command line followed by its
 * environment. The tag is the chat a provider process was launched for, and
 * everything it started inherits it. The last one wins: the environment
 * follows the arguments, which could quote the name.
 */
export function parsePsThreadTags(raw: string): Map<number, string> {
  const tags = new Map<number, string>();
  for (const line of raw.split("\n")) {
    const pid = /^\s*(\d+)\s/u.exec(line);
    if (!pid) continue;
    const matches = [...line.matchAll(THREAD_TAG)];
    const threadId = matches.at(-1)?.[1];
    if (threadId) tags.set(Number(pid[1]), threadId);
  }
  return tags;
}

/** `<pid>|<command line>` lines from `Win32_Process`. */
export function parseWindowsCommandLines(raw: string): Map<number, string> {
  const lines = new Map<number, string>();
  for (const line of raw.split(/\r?\n/u)) {
    const bar = line.indexOf("|");
    if (bar < 0) continue;
    const pid = Number(line.slice(0, bar).trim());
    const commandLine = line.slice(bar + 1).trim();
    if (Number.isInteger(pid) && pid > 0 && commandLine.length > 0) lines.set(pid, commandLine);
  }
  return lines;
}

/**
 * `launchctl list` rows (`PID\tStatus\tLabel`) as pid → label, for the jobs
 * running right now. Jobs that are loaded but stopped show `-` and are skipped.
 */
export function parseLaunchctlList(raw: string): Map<number, string> {
  const jobs = new Map<number, string>();
  for (const line of raw.split("\n")) {
    const [pid, , label] = line.split("\t");
    const id = Number(pid);
    if (Number.isInteger(id) && id > 0 && label && label.trim().length > 0) {
      jobs.set(id, label.trim());
    }
  }
  return jobs;
}
