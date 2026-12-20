// @effect-diagnostics nodeBuiltinImport:off - Hardware discovery probes OS specs via node:os and bounded read-only system tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import { NonNegativeInt, type VibeDeviceHardwareSummary } from "@t3tools/contracts";

const GPU_PROBE_TIMEOUT_MS = 1_500;
const GPU_PROBE_MAX_BUFFER_BYTES = 128 * 1024;
const MAX_SUMMARY_LENGTH = 160;

export interface HostHardwareProbeRuntime {
  readonly platform: () => string;
  readonly arch: () => string;
  readonly cpus: () => ReadonlyArray<{ readonly model?: string | undefined }>;
  readonly totalmem: () => number;
  readonly runGpuCommand: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { readonly status: number | null; readonly stdout: string };
}

function defaultRunGpuCommand(
  command: string,
  args: ReadonlyArray<string>,
): { readonly status: number | null; readonly stdout: string } {
  try {
    const result = NodeChildProcess.spawnSync(command, args, {
      encoding: "utf8",
      timeout: GPU_PROBE_TIMEOUT_MS,
      maxBuffer: GPU_PROBE_MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    return {
      status: result.status,
      stdout: typeof result.stdout === "string" ? result.stdout : "",
    };
  } catch {
    return { status: null, stdout: "" };
  }
}

const DEFAULT_RUNTIME: HostHardwareProbeRuntime = {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Synchronous OS hardware probe outside Effect runtime (overridable via runtime parameter).
  platform: () => NodeOS.platform(),
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Synchronous OS hardware probe outside Effect runtime (overridable via runtime parameter).
  arch: () => NodeOS.arch(),
  cpus: () => NodeOS.cpus(),
  totalmem: () => NodeOS.totalmem(),
  runGpuCommand: defaultRunGpuCommand,
};

function sanitizeSummary(raw: string): string | null {
  const cleaned = raw
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > MAX_SUMMARY_LENGTH
    ? `${cleaned.slice(0, MAX_SUMMARY_LENGTH - 1)}…`
    : cleaned;
}

function parseDarwinGpuSummary(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as {
      readonly SPDisplaysDataType?: ReadonlyArray<{
        readonly sppci_model?: unknown;
        readonly spdisplays_vram?: unknown;
        readonly spdisplays_vram_shared?: unknown;
        readonly sppci_cores?: unknown;
      }>;
    };
    const displays = parsed.SPDisplaysDataType;
    if (!Array.isArray(displays) || displays.length === 0) return null;
    const parts: Array<string> = [];
    for (const entry of displays) {
      if (!entry || typeof entry !== "object") continue;
      const model = typeof entry.sppci_model === "string" ? entry.sppci_model.trim() : "";
      if (!model) continue;
      const vram =
        typeof entry.spdisplays_vram === "string"
          ? entry.spdisplays_vram.trim()
          : typeof entry.spdisplays_vram_shared === "string"
            ? `${entry.spdisplays_vram_shared.trim()} shared`
            : "";
      const cores =
        typeof entry.sppci_cores === "string" || typeof entry.sppci_cores === "number"
          ? `${String(entry.sppci_cores).trim()}-core`
          : "";
      const details = [cores, vram].filter(Boolean).join(", ");
      parts.push(details ? `${model} (${details})` : model);
    }
    return parts.length > 0 ? sanitizeSummary(parts.join(" + ")) : null;
  } catch {
    return null;
  }
}

function parseNvidiaSmiSummary(stdout: string): string | null {
  const entries = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [nameRaw, memRaw] = line.split(",").map((part) => part.trim());
      if (!nameRaw) return null;
      const memMiB = memRaw ? Number.parseInt(memRaw, 10) : Number.NaN;
      if (Number.isFinite(memMiB) && memMiB > 0) {
        const gib = Math.round((memMiB / 1024) * 10) / 10;
        return `${nameRaw} (${gib} GiB VRAM)`;
      }
      return nameRaw;
    })
    .filter((entry): entry is string => entry !== null);
  return entries.length > 0 ? sanitizeSummary(entries.join(" + ")) : null;
}

function parseLspciGpuSummary(stdout: string): string | null {
  const entries = stdout
    .split(/\r?\n/u)
    .filter((line) =>
      /\b(?:VGA compatible controller|3D controller|Display controller)\b/iu.test(line),
    )
    .map((line) => line.replace(/^[^:]+:\s*/u, "").trim())
    .filter((line) => line.length > 0);
  return entries.length > 0 ? sanitizeSummary(entries.join(" + ")) : null;
}

function parseWindowsGpuSummary(stdout: string): string | null {
  const entries = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^Name\b/iu.test(line));
  return entries.length > 0 ? sanitizeSummary(entries.join(" + ")) : null;
}

function detectGpuSummary(
  platform: string,
  runtime: HostHardwareProbeRuntime,
): { readonly gpuSummary: string | null; readonly gpuNote: string | null } {
  if (platform === "darwin") {
    const res = runtime.runGpuCommand("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"]);
    if (res.status === 0) {
      const parsed = parseDarwinGpuSummary(res.stdout);
      if (parsed) return { gpuSummary: parsed, gpuNote: null };
    }
    return { gpuSummary: null, gpuNote: "GPU details unavailable on this host." };
  }
  if (platform === "linux") {
    const smi = runtime.runGpuCommand("nvidia-smi", [
      "--query-gpu=name,memory.total",
      "--format=csv,noheader,nounits",
    ]);
    if (smi.status === 0) {
      const parsed = parseNvidiaSmiSummary(smi.stdout);
      if (parsed) return { gpuSummary: parsed, gpuNote: null };
    }
    const lspci = runtime.runGpuCommand("lspci", []);
    if (lspci.status === 0) {
      const parsed = parseLspciGpuSummary(lspci.stdout);
      if (parsed) return { gpuSummary: parsed, gpuNote: null };
    }
    return { gpuSummary: null, gpuNote: "GPU details unavailable on this host." };
  }
  if (platform === "win32") {
    const smi = runtime.runGpuCommand("nvidia-smi", [
      "--query-gpu=name,memory.total",
      "--format=csv,noheader,nounits",
    ]);
    if (smi.status === 0) {
      const parsed = parseNvidiaSmiSummary(smi.stdout);
      if (parsed) return { gpuSummary: parsed, gpuNote: null };
    }
    const ps = runtime.runGpuCommand("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      '(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join "`n"',
    ]);
    if (ps.status === 0) {
      const parsed = parseWindowsGpuSummary(ps.stdout);
      if (parsed) return { gpuSummary: parsed, gpuNote: null };
    }
    return { gpuSummary: null, gpuNote: "GPU details unavailable on this host." };
  }
  return { gpuSummary: null, gpuNote: "GPU probing not supported on this platform." };
}

/** Collects target device hardware specs cleanly without ever throwing. */
export function probeVibeDeviceHardware(
  runtime: HostHardwareProbeRuntime = DEFAULT_RUNTIME,
): VibeDeviceHardwareSummary {
  let platform = "unknown";
  let arch = "unknown";
  try {
    platform = runtime.platform() || "unknown";
  } catch {
    platform = "unknown";
  }
  try {
    arch = runtime.arch() || "unknown";
  } catch {
    arch = "unknown";
  }

  const notes: Array<string> = [];

  let cpuModel: string | null = null;
  let cpuCores: typeof NonNegativeInt.Type | null = null;
  try {
    const cpus = runtime.cpus();
    if (Array.isArray(cpus) && cpus.length > 0) {
      cpuCores = NonNegativeInt.make(cpus.length);
      const rawModel = cpus[0]?.model;
      cpuModel = typeof rawModel === "string" ? sanitizeSummary(rawModel) : null;
    } else {
      notes.push("CPU info unavailable.");
    }
  } catch {
    notes.push("CPU info unavailable.");
  }

  let memoryGiB: number | null = null;
  try {
    const totalBytes = runtime.totalmem();
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      memoryGiB = Math.round((totalBytes / 1024 ** 3) * 10) / 10;
    } else {
      notes.push("RAM size unavailable.");
    }
  } catch {
    notes.push("RAM size unavailable.");
  }

  let gpuSummary: string | null = null;
  try {
    const gpu = detectGpuSummary(platform, runtime);
    gpuSummary = gpu.gpuSummary;
    if (gpu.gpuSummary === null && gpu.gpuNote) {
      notes.push(gpu.gpuNote);
    }
  } catch {
    notes.push("GPU details unavailable on this host.");
  }

  return {
    cpuModel,
    cpuCores,
    memoryGiB,
    gpuSummary,
    platform,
    arch,
    ...(notes.length > 0 ? { unavailableReason: notes.join(" ") } : {}),
  };
}

let cachedDeviceHardware: VibeDeviceHardwareSummary | null = null;

/** Returns the cached process-level target device hardware summary (collected once per process). */
export function getCachedVibeDeviceHardware(): VibeDeviceHardwareSummary {
  if (cachedDeviceHardware === null) {
    cachedDeviceHardware = probeVibeDeviceHardware();
  }
  return cachedDeviceHardware;
}

/** Test-only override/reset for cached device hardware summary. */
export function setCachedVibeDeviceHardwareForTest(
  summary: VibeDeviceHardwareSummary | null,
): void {
  cachedDeviceHardware = summary;
}

/** Formats a terse one-line hardware summary suitable for ticket-creation prompts and MCP output. */
export function formatVibeDeviceHardwareSummary(
  hardware: VibeDeviceHardwareSummary | null | undefined,
): string {
  if (!hardware) {
    return "Target device hardware specs unavailable — estimate conservatively.";
  }
  const parts: Array<string> = [];
  if (hardware.cpuModel || hardware.cpuCores !== null) {
    const cpuLabel = [
      hardware.cpuModel,
      hardware.cpuCores !== null ? `${hardware.cpuCores} cores` : null,
    ]
      .filter(Boolean)
      .join(", ");
    parts.push(`CPU: ${cpuLabel}`);
  } else {
    parts.push("CPU: unavailable");
  }
  if (hardware.memoryGiB !== null) {
    parts.push(`RAM: ${hardware.memoryGiB} GiB`);
  } else {
    parts.push("RAM: unavailable");
  }
  if (hardware.gpuSummary) {
    parts.push(`GPU: ${hardware.gpuSummary}`);
  } else {
    parts.push("GPU: unavailable");
  }
  parts.push(`OS: ${hardware.platform}/${hardware.arch}`);
  return hardware.unavailableReason
    ? `${parts.join(" · ")} (${hardware.unavailableReason})`
    : parts.join(" · ");
}
