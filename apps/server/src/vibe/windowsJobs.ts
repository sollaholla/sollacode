// @effect-diagnostics nodeBuiltinImport:off - Windows kernel job control through the system PowerShell.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { JobProcess } from "./processHost.ts";
import type { ResolvedSpawnCommand } from "@t3tools/shared/shell";

const system = NodePath.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const powershell = NodePath.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");

// The wrapper joins the job before starting the provider. Detached descendants
// remain members even if the wrapper exits. Deliberately no KILL_ON_JOB_CLOSE:
// the server can reopen a live job after an update.
const prelude = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VibeJob {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attrs,string name);
  public static IntPtr Create(string name) {
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero || Marshal.GetLastWin32Error() == 183)
      throw new InvalidOperationException("Cannot create private job");
    return job;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr OpenJobObject(uint access,bool inherit,string name);
  public static IntPtr Open(string name, bool stop) {
    IntPtr handle = OpenJobObject(stop ? 14u : 4u, false, name);
    if (handle == IntPtr.Zero && Marshal.GetLastWin32Error() != 2)
      throw new InvalidOperationException("Cannot inspect job");
    return handle;
  }
  [DllImport("kernel32.dll")]
  public static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll")]
  public static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll")]
  public static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool member);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")]
  static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr buffer,int size,IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job,int kind,byte[] buffer,int size);
  public static void Freeze(IntPtr job,bool paused) {
    byte[] data = new byte[16];
    data[0] = 1; // FreezeOperation
    data[4] = (byte)(paused ? 1 : 0);
    if (!SetInformationJobObject(job,18,data,data.Length))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
  public static int[] Members(IntPtr job) {
    int size = 8 + 8192 * IntPtr.Size;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job,3,buffer,size,IntPtr.Zero)) throw new InvalidOperationException();
      int count = Marshal.ReadInt32(buffer,4);
      if (count < 0 || count > 8192) throw new InvalidOperationException();
      int[] ids = new int[count];
      for(int i=0;i<count;i++) ids[i] = Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size).ToInt32();
      return ids;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
}
'@
`;
function args(script: string) {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(prelude + script, "utf16le").toString("base64"),
  ];
}

function quote(value: string) {
  return '"' + value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1") + '"';
}

export function windowsJobCommand(
  command: ResolvedSpawnCommand,
  env: NodeJS.ProcessEnv,
): ResolvedSpawnCommand {
  // Data stays out of the PowerShell program. Preserve the shared resolver's
  // cmd.exe escaping for batch shims, and use CRT quoting for direct launches.
  env.SOLLA_JOB_FILE = command.shell ? NodePath.win32.join(system, "cmd.exe") : command.command;
  env.SOLLA_JOB_ARGS = command.shell
    ? '/d /s /c "' + [command.command, ...command.args].join(" ") + '"'
    : command.args.map(quote).join(" ");
  return {
    command: powershell,
    shell: false,
    args: args(String.raw`
$job = [VibeJob]::Create("Local\SollaVibe-$env:SOLLA_JOB")
if ($job -eq [IntPtr]::Zero -or ![VibeJob]::AssignProcessToJobObject($job,[Diagnostics.Process]::GetCurrentProcess().Handle)) { throw 'Cannot join job' }
$info = New-Object Diagnostics.ProcessStartInfo
$info.UseShellExecute = $false
$info.FileName = $env:SOLLA_JOB_FILE
$info.Arguments = [string]$env:SOLLA_JOB_ARGS
Remove-Item Env:SOLLA_JOB, Env:SOLLA_JOB_FILE, Env:SOLLA_JOB_ARGS -ErrorAction SilentlyContinue
$child = [Diagnostics.Process]::Start($info)
$child.WaitForExit()
exit $child.ExitCode
`),
  };
}

export async function windowsJobs(
  tokens: readonly string[],
  witness?: JobProcess,
  action: "pause" | "resume" | "cancel" = "cancel",
) {
  if (witness && tokens.length !== 1) throw Error("Expected a single job to stop");
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    powershell,
    args(String.raw`
foreach ($token in $env:SOLLA_JOBS.Split(',')) {
  $job = [VibeJob]::Open("Local\SollaVibe-$token", ($env:SOLLA_STOP -eq 'yes'))
  if ($job -eq [IntPtr]::Zero) { continue }
  try {
    # Verify a saved process on the same handle we terminate. If it exited
    # during the scan, the pending stop will retry with a fresh snapshot.
    $stop = $env:SOLLA_STOP -eq 'yes'
    foreach ($id in [VibeJob]::Members($job)) {
      if ($stop -and [string]$id -cne $env:SOLLA_PID) { continue }
      try {
        $p = [Diagnostics.Process]::GetProcessById($id)
        $member = $false
        if (![VibeJob]::IsProcessInJob($p.Handle,$job,[ref]$member)) { throw 'Cannot check membership' }
        if ($member) {
          $name = $p.MainModule.FileName
          $start = $p.StartTime.ToFileTimeUtc()
          if ($stop) {
            if ([string]$start -ceq $env:SOLLA_STARTED -and [string]::Equals($name,$env:SOLLA_EXE,[StringComparison]::Ordinal)) {
              if ($env:SOLLA_ACTION -ne 'cancel') {
                [VibeJob]::Freeze($job, ($env:SOLLA_ACTION -eq 'pause'))
                [Console]::WriteLine("applied")
              } elseif (![VibeJob]::TerminateJobObject($job,1)) { throw 'Cannot stop job' }
            }
            break
          }
          [Console]::WriteLine("$token $id $start $name")
        }
      } catch [ArgumentException] { continue }
        catch [InvalidOperationException] { continue }
        finally { if ($null -ne $p) { $p.Dispose(); $p = $null } }
    }
  } finally { [void][VibeJob]::CloseHandle($job) }
}
`),
    {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: {
        ...process.env,
        SOLLA_JOBS: tokens.join(","),
        SOLLA_ACTION: action,
        SOLLA_STOP: witness ? "yes" : "no",
        SOLLA_PID: String(witness?.pid ?? ""),
        SOLLA_STARTED: witness?.started ?? "",
        SOLLA_EXE: witness?.executable ?? "",
      },
    },
  );
  return stdout;
}
